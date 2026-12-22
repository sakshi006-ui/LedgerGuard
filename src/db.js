import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.resolve(__dirname, '..', 'ledgerguard.db');

// Open SQLite connection and enforce FinTech-grade concurrency & integrity settings
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

/**
 * Initializes all LedgerGuard tables and indexes, then seeds initial
 * accounts if the accounts table is empty.
 */
export function initDb() {
  db.exec(`
    -- Accounts hold identity metadata only.
    -- Balances are NEVER stored as a mutable column; they are derived from ledger_entries.
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      accountNumber TEXT NOT NULL UNIQUE,
      currency TEXT NOT NULL DEFAULT 'INR',
      createdAt TEXT NOT NULL
    );

    -- Immutable double-entry ledger.
    -- All monetary values are stored in integer paise (1 INR = 100 paise) to avoid float drift.
    CREATE TABLE IF NOT EXISTS ledger_entries (
      id TEXT PRIMARY KEY,
      transactionId TEXT NOT NULL,
      accountId TEXT NOT NULL,
      entryType TEXT NOT NULL CHECK (entryType IN ('DEBIT', 'CREDIT')),
      amountPaise INTEGER NOT NULL CHECK (amountPaise > 0),
      createdAt TEXT NOT NULL,
      FOREIGN KEY (accountId) REFERENCES accounts(id)
    );

    -- Prevents duplicate settlement execution on network retries.
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('PROCESSING', 'COMPLETED')),
      responseJson TEXT,
      createdAt TEXT NOT NULL
    );

    -- Transactional outbox for reliable, HMAC-signed webhook delivery with backoff.
    CREATE TABLE IF NOT EXISTS webhook_outbox (
      id TEXT PRIMARY KEY,
      transactionId TEXT NOT NULL,
      targetUrl TEXT NOT NULL,
      payloadJson TEXT NOT NULL,
      hmacSignature TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'DELIVERED', 'DEAD_LETTER')),
      attemptCount INTEGER NOT NULL DEFAULT 0,
      nextRetryAt TEXT NOT NULL,
      lastError TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_ledger_account ON ledger_entries(accountId);
    CREATE INDEX IF NOT EXISTS idx_ledger_tx ON ledger_entries(transactionId);
    CREATE INDEX IF NOT EXISTS idx_outbox_pending ON webhook_outbox(status, nextRetryAt);
  `);

  seedAccountsIfEmpty();
}

/**
 * Auto-seeds 4 realistic accounts on first boot.
 * Initial funding is recorded as immutable CREDIT ledger entries.
 */
function seedAccountsIfEmpty() {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM accounts').get();
  if (count > 0) return;

  const now = new Date().toISOString();
  const genesisTxId = `genesis-${crypto.randomUUID()}`;

  const initialAccounts = [
    {
      id: 'acc_bny_escrow',
      name: 'BNY Escrow Pool',
      accountNumber: 'LG-ESCROW-0001',
      initialCreditPaise: 500_000 * 100, // ₹5,00,000
    },
    {
      id: 'acc_merchant_a',
      name: 'Merchant A - Pune Tech',
      accountNumber: 'LG-MERCH-1001',
      initialCreditPaise: 50_000 * 100, // ₹50,000
    },
    {
      id: 'acc_vendor_b',
      name: 'Vendor B - Cloud Ops',
      accountNumber: 'LG-VEND-2001',
      initialCreditPaise: 25_000 * 100, // ₹25,000
    },
    {
      id: 'acc_settlement_fee',
      name: 'Settlement Fee Account',
      accountNumber: 'LG-FEE-9001',
      initialCreditPaise: 0, // ₹0
    },
  ];

  const insertAccount = db.prepare(`
    INSERT INTO accounts (id, name, accountNumber, currency, createdAt)
    VALUES (@id, @name, @accountNumber, 'INR', @createdAt)
  `);

  const insertLedgerEntry = db.prepare(`
    INSERT INTO ledger_entries (id, transactionId, accountId, entryType, amountPaise, createdAt)
    VALUES (@id, @transactionId, @accountId, 'CREDIT', @amountPaise, @createdAt)
  `);

  const seedTransaction = db.transaction(() => {
    for (const acc of initialAccounts) {
      insertAccount.run({
        id: acc.id,
        name: acc.name,
        accountNumber: acc.accountNumber,
        createdAt: now,
      });

      if (acc.initialCreditPaise > 0) {
        insertLedgerEntry.run({
          id: crypto.randomUUID(),
          transactionId: genesisTxId,
          accountId: acc.id,
          amountPaise: acc.initialCreditPaise,
          createdAt: now,
        });
      }
    }
  });

  seedTransaction();
}

/**
 * Derives current balances for all accounts directly from ledger_entries.
 */
export function getAllAccountBalances() {
  return db.prepare(`
    SELECT
      a.id,
      a.name,
      a.accountNumber,
      a.currency,
      COALESCE(SUM(
        CASE
          WHEN l.entryType = 'CREDIT' THEN l.amountPaise
          WHEN l.entryType = 'DEBIT' THEN -l.amountPaise
          ELSE 0
        END
      ), 0) AS balancePaise
    FROM accounts a
    LEFT JOIN ledger_entries l ON l.accountId = a.id
    GROUP BY a.id
    ORDER BY a.createdAt ASC, a.id ASC
  `).all();
}

// Ensure schema and seed data are initialized before any module runs top-level db.prepare()
initDb();

export default db;
