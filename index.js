import express from "express";
import {
  address,
  createSolanaRpc,
  compileTransaction,
  createTransactionMessage,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstruction,
  getBase64EncodedWireTransaction,
  createNoopSigner,
} from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import {
  getTransferInstruction,
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { getAddMemoInstruction } from "@solana-program/memo";
import {
  updateOrAppendSetComputeUnitLimitInstruction,
  setTransactionMessageComputeUnitPrice,
} from "@solana-program/compute-budget";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 3000;
const DEFAULT_NETWORK = "mainnet-beta";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenEqw";

function getRpcUrl(network) {
  return `https://api.${network}.solana.com`;
}

function createRpc(network) {
  return createSolanaRpc(getRpcUrl(network));
}

function parseCommitment(commitment) {
  if (!commitment) return undefined;
  const c = String(commitment).toLowerCase();
  if (c === "processed" || c === "confirmed" || c === "finalized") return c;
  return undefined;
}

function buildMemo(tokenType, from, to, amount, yid, notes) {
  if (notes != null && notes.length > 16) {
    throw new Error(`Notes must be 16 characters or less, got ${notes.length}`);
  }
  const n = notes ?? "";
  return `fuego|${tokenType}|f:${from}|t:${to}|a:${amount}|yid:${yid}|n:${n}`;
}

function isValidAddress(str) {
  if (typeof str !== "string" || str.length < 32) return false;
  try {
    address(str);
    return true;
  } catch {
    return false;
  }
}

app.use(express.json());

// CORS – allow GET/POST from any origin (match Rust server)
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/", (req, res) => {
  res.send("Fuego Server 🔥");
});

app.get("/health", (req, res) => {
  res.json({
    status: "healthy",
    service: "fuego-server",
    version: "0.1.0",
  });
});

app.get("/network", (req, res) => {
  res.json({ network: DEFAULT_NETWORK });
});

app.get("/wallet-address", (req, res) => {
  const home = process.env.HOME || process.env.USERPROFILE || "/";
  const configPath = path.join(home, ".fuego", "config.json");
  const walletPath = path.join(home, ".fuego", "wallet.json");

  try {
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, "utf8");
      const config = JSON.parse(content);
      if (config.walletAddress) {
        return res.json({
          success: true,
          data: {
            address: config.walletAddress,
            network: config.network || DEFAULT_NETWORK,
            source: "config",
          },
        });
      }
    }
    if (fs.existsSync(walletPath)) {
      const content = fs.readFileSync(walletPath, "utf8");
      const wallet = JSON.parse(content);
      if (wallet.address) {
        return res.json({
          success: true,
          data: {
            address: wallet.address,
            network: wallet.network || DEFAULT_NETWORK,
            source: "wallet",
          },
        });
      }
    }
  } catch (_) {}

  res.json({
    success: false,
    error: "No wallet found. Initialize with: node src/cli/init.ts",
  });
});

app.post("/latest-hash", async (req, res) => {
  try {
    const { network } = req.body || {};
    const rpc = createRpc(network || DEFAULT_NETWORK);
    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const blockhashStr =
      typeof latestBlockhash.blockhash === "string"
        ? latestBlockhash.blockhash
        : String(latestBlockhash.blockhash);
    res.json({
      success: true,
      data: {
        blockhash: blockhashStr,
        network: network || DEFAULT_NETWORK,
      },
    });
  } catch (e) {
    res.json({
      success: false,
      error: `Failed to get latest blockhash: ${e.message}`,
    });
  }
});

app.post("/balance", async (req, res) => {
  try {
    const { network, address: addr } = req.body || {};
    if (!addr) {
      return res.json({ success: false, error: "Missing address" });
    }
    if (!isValidAddress(addr)) {
      return res.json({ success: false, error: "Invalid wallet address" });
    }
    const rpc = createRpc(network || DEFAULT_NETWORK);
    const { value: lamports } = await rpc.getBalance(address(addr)).send();
    const lamportsNum =
      typeof lamports === "bigint" ? Number(lamports) : lamports;
    const sol = lamportsNum / 1e9;
    res.json({
      success: true,
      data: {
        address: addr,
        lamports: lamportsNum,
        sol,
        network: network || DEFAULT_NETWORK,
      },
    });
  } catch (e) {
    res.json({
      success: false,
      error: `Failed to get balance: ${e.message}`,
    });
  }
});

async function getTokenBalance(
  network,
  addr,
  mintAddress,
  tokenName,
  commitment,
) {
  const rpc = createRpc(network || DEFAULT_NETWORK);
  const [ata] = await findAssociatedTokenPda({
    mint: address(mintAddress),
    owner: address(addr),
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const options = commitment ? { commitment: parseCommitment(commitment) } : {};
  const response = await rpc.getTokenAccountBalance(ata, options).send();
  if (!response.value) {
    throw new Error("No token account");
  }
  const v = response.value;
  return {
    address: addr,
    amount: v.amount,
    decimals: v.decimals,
    ui_amount: v.uiAmountString ?? String(v.uiAmount ?? "0"),
    network: network || DEFAULT_NETWORK,
    token: tokenName,
  };
}

app.post("/usdc-balance", async (req, res) => {
  try {
    const { network, address: addr, commitment } = req.body || {};
    if (!addr) {
      return res.json({ success: false, error: "Missing address" });
    }
    if (!isValidAddress(addr)) {
      return res.json({ success: false, error: "Invalid wallet address" });
    }
    const data = await getTokenBalance(
      network,
      addr,
      USDC_MINT,
      "USDC",
      commitment,
    );
    res.json({ success: true, data });
  } catch (e) {
    res.json({
      success: false,
      error: `Failed to get USDC balance: ${e.message}`,
    });
  }
});

app.post("/usdt-balance", async (req, res) => {
  try {
    const { network, address: addr, commitment } = req.body || {};
    if (!addr) {
      return res.json({ success: false, error: "Missing address" });
    }
    if (!isValidAddress(addr)) {
      return res.json({ success: false, error: "Invalid wallet address" });
    }
    const data = await getTokenBalance(
      network,
      addr,
      USDT_MINT,
      "USDT",
      commitment,
    );
    res.json({ success: true, data });
  } catch (e) {
    res.json({
      success: false,
      error: `Failed to get USDT balance: ${e.message}`,
    });
  }
});

app.post("/build-transfer-sol", async (req, res) => {
  try {
    const {
      network,
      from_address,
      to_address,
      amount,
      yid,
      notes,
      fee_amount,
    } = req.body || {};
    if (!from_address || !to_address || amount == null || !yid) {
      return res.json({
        success: false,
        error: "Missing from_address, to_address, amount, or yid",
      });
    }
    if (!isValidAddress(from_address) || !isValidAddress(to_address)) {
      return res.json({
        success: false,
        error: "Invalid from_address or to_address",
      });
    }
    const amountLamports = BigInt(Math.floor(parseFloat(String(amount)) * 1e9));
    const memoText = buildMemo(
      "SOL",
      from_address,
      to_address,
      amountLamports.toString(),
      yid,
      notes,
    );
    const rpc = createRpc(network || DEFAULT_NETWORK);
    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const fromSigner = createNoopSigner(address(from_address));
    const feeAmountMicroLamports = fee_amount ? BigInt(fee_amount) : 0n;
    let msg = createTransactionMessage({ version: 0 });
    msg = setTransactionMessageFeePayer(address(from_address), msg);
    msg = setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, msg);
    msg = updateOrAppendSetComputeUnitLimitInstruction(100_000, msg);
    msg = setTransactionMessageComputeUnitPrice(feeAmountMicroLamports, msg);
    msg = appendTransactionMessageInstruction(
      getTransferSolInstruction({
        source: fromSigner,
        destination: address(to_address),
        amount: amountLamports,
      }),
      msg,
    );
    msg = appendTransactionMessageInstruction(
      getAddMemoInstruction({ memo: memoText }),
      msg,
    );
    const transaction = compileTransaction(msg);
    const transactionBase64 = getBase64EncodedWireTransaction(transaction);
    const blockhashStr =
      typeof latestBlockhash.blockhash === "string"
        ? latestBlockhash.blockhash
        : String(latestBlockhash.blockhash);
    res.json({
      success: true,
      data: {
        transaction: transactionBase64,
        blockhash: blockhashStr,
        from: from_address,
        to: to_address,
        amount: String(amount),
        yid,
        memo: memoText,
        network: network || DEFAULT_NETWORK,
      },
    });
  } catch (e) {
    res.json({
      success: false,
      error: e.message || String(e),
    });
  }
});

app.post("/build-transfer-usdc", async (req, res) => {
  try {
    const {
      network,
      from_address,
      to_address,
      amount,
      yid,
      notes,
      fee_amount,
    } = req.body || {};
    if (!from_address || !to_address || amount == null || !yid) {
      return res.json({
        success: false,
        error: "Missing from_address, to_address, amount, or yid",
      });
    }
    if (!isValidAddress(from_address) || !isValidAddress(to_address)) {
      return res.json({
        success: false,
        error: "Invalid from_address or to_address",
      });
    }
    const amountRaw = BigInt(Math.floor(parseFloat(String(amount)) * 1e6));
    const memoText = buildMemo(
      "USDC",
      from_address,
      to_address,
      amountRaw.toString(),
      yid,
      notes,
    );
    const rpc = createRpc(network || DEFAULT_NETWORK);
    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const [sourceAta] = await findAssociatedTokenPda({
      mint: address(USDC_MINT),
      owner: address(from_address),
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const [destAta] = await findAssociatedTokenPda({
      mint: address(USDC_MINT),
      owner: address(to_address),
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const feeAmountMicroLamports = fee_amount ? BigInt(fee_amount) : 0n;
    let msg = createTransactionMessage({ version: 0 });
    msg = setTransactionMessageFeePayer(address(from_address), msg);
    msg = setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, msg);
    msg = updateOrAppendSetComputeUnitLimitInstruction(100_000, msg);
    msg = setTransactionMessageComputeUnitPrice(feeAmountMicroLamports, msg);
    msg = appendTransactionMessageInstruction(
      getTransferInstruction({
        source: sourceAta,
        destination: destAta,
        authority: address(from_address),
        amount: amountRaw,
      }),
      msg,
    );
    msg = appendTransactionMessageInstruction(
      getAddMemoInstruction({ memo: memoText }),
      msg,
    );
    const transaction = compileTransaction(msg);
    const transactionBase64 = getBase64EncodedWireTransaction(transaction);
    const blockhashStr =
      typeof latestBlockhash.blockhash === "string"
        ? latestBlockhash.blockhash
        : String(latestBlockhash.blockhash);
    res.json({
      success: true,
      data: {
        transaction: transactionBase64,
        blockhash: blockhashStr,
        from: from_address,
        to: to_address,
        amount: String(amount),
        yid,
        memo: memoText,
        network: network || DEFAULT_NETWORK,
      },
    });
  } catch (e) {
    res.json({
      success: false,
      error: e.message || String(e),
    });
  }
});

app.post("/build-transfer-usdt", async (req, res) => {
  try {
    const {
      network,
      from_address,
      to_address,
      amount,
      yid,
      notes,
      fee_amount,
    } = req.body || {};
    if (!from_address || !to_address || amount == null || !yid) {
      return res.json({
        success: false,
        error: "Missing from_address, to_address, amount, or yid",
      });
    }
    if (!isValidAddress(from_address) || !isValidAddress(to_address)) {
      return res.json({
        success: false,
        error: "Invalid from_address or to_address",
      });
    }
    const amountRaw = BigInt(Math.floor(parseFloat(String(amount)) * 1e6));
    const memoText = buildMemo(
      "USDT",
      from_address,
      to_address,
      amountRaw.toString(),
      yid,
      notes,
    );
    const rpc = createRpc(network || DEFAULT_NETWORK);
    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const [sourceAta] = await findAssociatedTokenPda({
      mint: address(USDT_MINT),
      owner: address(from_address),
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const [destAta] = await findAssociatedTokenPda({
      mint: address(USDT_MINT),
      owner: address(to_address),
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    let msg = createTransactionMessage({ version: 0 });
    msg = setTransactionMessageFeePayer(address(from_address), msg);
    msg = setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, msg);
    msg = updateOrAppendSetComputeUnitLimitInstruction(300_000, msg);
    msg = setTransactionMessageComputeUnitPrice(100n, msg);
    msg = appendTransactionMessageInstruction(
      getTransferInstruction({
        source: sourceAta,
        destination: destAta,
        authority: address(from_address),
        amount: amountRaw,
      }),
      msg,
    );
    msg = appendTransactionMessageInstruction(
      getAddMemoInstruction({ memo: memoText }),
      msg,
    );
    const transaction = compileTransaction(msg);
    const transactionBase64 = getBase64EncodedWireTransaction(transaction);
    const blockhashStr =
      typeof latestBlockhash.blockhash === "string"
        ? latestBlockhash.blockhash
        : String(latestBlockhash.blockhash);
    res.json({
      success: true,
      data: {
        transaction: transactionBase64,
        blockhash: blockhashStr,
        from: from_address,
        to: to_address,
        amount: String(amount),
        yid,
        memo: memoText,
        network: network || DEFAULT_NETWORK,
      },
    });
  } catch (e) {
    res.json({
      success: false,
      error: e.message || String(e),
    });
  }
});

app.post("/submit-transaction", async (req, res) => {
  try {
    const { network, transaction: txBase64, commitment } = req.body || {};
    if (!txBase64) {
      return res.json({
        success: false,
        error: "Missing transaction (base64)",
      });
    }
    let txBytes;
    try {
      txBytes = Buffer.from(txBase64, "base64");
    } catch {
      return res.json({
        success: false,
        error: "Failed to decode transaction - invalid base64",
      });
    }
    const rpc = createRpc(network || DEFAULT_NETWORK);
    const sendOptions = {
      encoding: "base64",
      preflightCommitment: parseCommitment(commitment) || "confirmed",
    };
    const signature = await rpc.sendTransaction(txBase64, sendOptions).send();
    const sigString =
      typeof signature === "string" ? signature : String(signature);
    const explorerLink = `https://explorer.solana.com/tx/${sigString}?cluster=${
      network === "mainnet-beta" ? "mainnet-beta" : network || "mainnet-beta"
    }`;
    res.json({
      success: true,
      data: {
        signature: sigString,
        explorer_link: explorerLink,
        network: network || DEFAULT_NETWORK,
        status: "submitted",
      },
    });
  } catch (e) {
    res.json({
      success: false,
      error: `Failed to submit transaction: ${e.message}`,
    });
  }
});

app.post("/transaction-history", async (req, res) => {
  try {
    const { address: addr, network, limit } = req.body || {};
    if (!addr) {
      return res.json({ success: false, error: "Missing address" });
    }
    if (!isValidAddress(addr)) {
      return res.json({ success: false, error: "Invalid wallet address" });
    }
    const rpc = createRpc(network || DEFAULT_NETWORK);
    const opts = { limit: limit ?? 10 };
    const response = await rpc
      .getSignaturesForAddress(address(addr), opts)
      .send();
    const signatures = response.value ?? [];
    const fuegoTransactions = signatures.filter(
      (s) => s.memo && String(s.memo).toLowerCase().includes("fuego"),
    );
    res.json({
      success: true,
      data: fuegoTransactions,
      network: network || DEFAULT_NETWORK,
      status: "Successful account signatures request",
    });
  } catch (e) {
    res.json({
      success: false,
      error: e.message || String(e),
    });
  }
});

app.post("/all-transactions", async (req, res) => {
  try {
    const { address: addr, network, limit } = req.body || {};
    if (!addr) {
      return res.json({ success: false, error: "Missing address" });
    }
    if (!isValidAddress(addr)) {
      return res.json({ success: false, error: "Invalid wallet address" });
    }
    const rpc = createRpc(network || DEFAULT_NETWORK);
    const opts = { limit: limit ?? 20 };
    const response = await rpc
      .getSignaturesForAddress(address(addr), opts)
      .send();
    const signatures = response.value ?? [];
    res.json({
      success: true,
      data: signatures,
      network: network || DEFAULT_NETWORK,
      status: "Successful all transactions request",
    });
  } catch (e) {
    res.json({
      success: false,
      error: e.message || String(e),
    });
  }
});

app.listen(PORT, () => {
  console.log(`🔥 Fuego server running on http://localhost:${PORT}`);
  console.log("Endpoints:");
  console.log("  READ:");
  console.log("    GET  /health - Health check");
  console.log("    GET  /network - Get default network");
  console.log("    GET  /wallet-address - Get local wallet address");
  console.log("    POST /latest-hash - Get latest blockhash");
  console.log("    POST /balance - Get SOL balance");
  console.log("    POST /usdc-balance - Get USDC balance");
  console.log("    POST /usdt-balance - Get USDT balance");
  console.log("  TRANSFER:");
  console.log("    POST /build-transfer-usdc - Build unsigned USDC transfer");
  console.log("    POST /build-transfer-sol - Build unsigned SOL transfer");
  console.log("    POST /build-transfer-usdt - Build unsigned USDT transfer");
  console.log("    POST /submit-transaction - Broadcast signed transaction");
  console.log("  HISTORY:");
  console.log("    POST /transaction-history - Get Fuego transactions");
  console.log("    POST /all-transactions - Get all transactions");
});
