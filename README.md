# LedgerGuard — Double-Entry Payment Settlement & Webhook Retry Engine

A minimal, FinTech-grade Node.js settlement engine built with `express`, `better-sqlite3`, and Node's built-in `crypto` module. Designed to demonstrate core payment infrastructure patterns: **Double-Entry Accounting**, **Idempotency Keys**, **HMAC-SHA256 Webhook Signatures**, and the **Transactional Outbox + Dead-Letter Queue (DLQ)** pattern.

---

## Quick Start

```bash
npm install
npm start
```

Open `http://localhost:3000` to access the live Operations Dashboard.

---

## Core FinTech Architecture Patterns

### 1. Double-Entry Accounting (`src/db.js`, `src/ledgerService.js`)
- **No mutable `balance` column**: Accounts store only identity metadata (`id`, `name`, `accountNumber`, `currency`). Current balances are always derived via `SUM(CREDIT) - SUM(DEBIT)` over immutable `ledger_entries`.
- **Integer Paise (`amountPaise`)**: All monetary values are stored as integers (`₹5,00,000` = `50000000` paise) to eliminate IEEE-754 floating-point rounding drift.
- **Zero-sum invariant**: Every transfer atomically inserts one `DEBIT` and one `CREDIT` row sharing a `transactionId` inside a single SQLite `db.transaction(...)`.

### 2. Idempotency Keys (`src/idempotencyMiddleware.js`)
- Payment clients retry requests on timeouts or dropped connections. Without idempotency, retries cause **double debits**.
- `POST /api/transfers` requires an `Idempotency-Key` header.
- The final JSON response is saved in `idempotency_keys` **inside the same atomic database transaction** as the ledger entries.
- Replaying the same `Idempotency-Key` short-circuits immediately with `200 OK`, the cached response, and `X-Idempotent-Replay: true`—creating **zero duplicate ledger rows**.

### 3. HMAC-SHA256 Webhook Signatures (`src/ledgerService.js`, `src/webhookWorker.js`)
- Outbound webhooks are signed with `crypto.createHmac('sha256', 'bny-secret-key')` over the JSON payload and sent in the `X-LedgerGuard-Signature` header.
- The receiver (`POST /api/mock-partner-webhook`) recomputes the HMAC over the request body to verify authenticity and detect tampering.

### 4. Transactional Outbox & Dead-Letter Queue (`src/webhookWorker.js`)
- **Why not `fetch()` inside the API handler?** If the database commits and `fetch()` fails (or the process crashes), the partner never receives the event (dual-write problem).
- Instead, `executeTransfer` writes the `PENDING` webhook into `webhook_outbox` **atomically** with the `ledger_entries`.
- A background worker polls every `2s` and delivers webhooks with exponential backoff (`2s → 6s → 18s`).
- After `3` failed attempts, the event moves to `DEAD_LETTER` (`DLQ`), where operators can inspect `lastError` and trigger manual recovery via `POST /api/outbox/:id/replay`.
