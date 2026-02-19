# fuego-express-server

Express server for Node.js (JavaScript), reimplementing the Fuego Solana server using **@solana/kit** and compatible program clients.

## Setup

```bash
npm install
```

## Run

```bash
npm start
```

Server runs at `http://localhost:3000` (or the port in `PORT` env var).

## Endpoints

**READ**

- `GET /` – welcome message
- `GET /health` – health check
- `GET /network` – default network
- `GET /wallet-address` – local wallet from `~/.fuego/config.json` or `~/.fuego/wallet.json`
- `POST /latest-hash` – body: `{ "network" }` → latest blockhash
- `POST /balance` – body: `{ "network", "address" }` → SOL balance
- `POST /usdc-balance` – body: `{ "network", "address", "commitment?" }` → USDC balance
- `POST /usdt-balance` – body: `{ "network", "address", "commitment?" }` → USDT balance

**TRANSFER (build unsigned tx; client/agent signs and submits)**

- `POST /build-transfer-sol` – body: `{ "network", "from_address", "to_address", "amount", "yid", "notes?", "fee_amount?" }`
- `POST /build-transfer-usdc` – same shape
- `POST /build-transfer-usdt` – same shape
- `POST /submit-transaction` – body: `{ "network", "transaction" }` (base64 signed transaction)

**HISTORY**

- `POST /transaction-history` – body: `{ "address", "network", "limit?" }` → Fuego memos only
- `POST /all-transactions` – body: `{ "address", "network", "limit?" }` → all signatures

## Stack

- **Express** – HTTP server
- **@solana/kit** – RPC, addresses, transaction messages, compile/serialize, noop signer
- **@solana-program/system** – SOL transfer instruction
- **@solana-program/token** – SPL transfer, ATA PDA
- **@solana-program/memo** – memo instruction
- **@solana-program/compute-budget** – compute unit limit/price
