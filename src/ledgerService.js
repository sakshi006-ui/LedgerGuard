import crypto from 'node:crypto';
import db from './db.js';

const WEBHOOK_SECRET = 'bny-secret-key';

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

const findAccountStmt = db.prepare(`
  SELECT id FROM accounts WHERE id = ?
`);

const getBalanceStmt = db.prepare(`
  SELECT COALESCE(SUM(
    CASE
      WHEN entryType = 'CREDIT' THEN amountPaise
      WHEN entryType = 'DEBIT' THEN -amountPaise
      ELSE 0
    END
  ), 0) AS balancePaise
  FROM ledger_entries
  WHERE accountId = ?
`);

const insertLedgerEntryStmt = db.prepare(`
  INSERT INTO ledger_entries (id, transactionId, accountId, entryType, amountPaise, createdAt)
  VALUES (@id, @transactionId, @accountId, @entryType, @amountPaise, @createdAt)
`);

const insertOutboxStmt = db.prepare(`
  INSERT INTO webhook_outbox (
    id, transactionId, targetUrl, payloadJson, hmacSignature, status, attemptCount, nextRetryAt, lastError
  )
  VALUES (
    @id, @transactionId, @targetUrl, @payloadJson, @hmacSignature, 'PENDING', 0, @nextRetryAt, NULL
  )
`);

const insertIdempotencyStmt = db.prepare(`
  INSERT INTO idempotency_keys (key, status, responseJson, createdAt)
  VALUES (@key, 'COMPLETED', @responseJson, @createdAt)
`);

/**
 * Derives an account's current balance in integer paise from immutable ledger_entries.
 */
export function getAccountBalancePaise(accountId) {
  const row = getBalanceStmt.get(accountId);
  return row ? row.balancePaise : 0;
}

/**
 * Executes an atomic double-entry transfer, enqueues an HMAC-signed webhook
 * in the transactional outbox, and records the idempotency response.
 */
export const executeTransfer = db.transaction(
  ({ idempotencyKey, fromAccountId, toAccountId, amountPaise, webhookUrl }) => {
    if (!fromAccountId || !toAccountId) {
      throw new HttpError(400, 'fromAccountId and toAccountId are required');
    }
    if (fromAccountId === toAccountId) {
      throw new HttpError(400, 'fromAccountId and toAccountId must be different');
    }
    if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
      throw new HttpError(400, 'amountPaise must be a positive integer');
    }

    if (!findAccountStmt.get(fromAccountId)) {
      throw new HttpError(404, `Sender account not found: ${fromAccountId}`);
    }
    if (!findAccountStmt.get(toAccountId)) {
      throw new HttpError(404, `Recipient account not found: ${toAccountId}`);
    }

    const senderBalancePaise = getAccountBalancePaise(fromAccountId);
    if (senderBalancePaise < amountPaise) {
      throw new HttpError(
        422,
        `Insufficient funds in ${fromAccountId}: available ${senderBalancePaise} paise, requested ${amountPaise} paise`
      );
    }

    const now = new Date().toISOString();
    const transactionId = `tx-${crypto.randomUUID()}`;

    // Double-entry: DEBIT sender and CREDIT recipient for the exact same amount
    insertLedgerEntryStmt.run({
      id: crypto.randomUUID(),
      transactionId,
      accountId: fromAccountId,
      entryType: 'DEBIT',
      amountPaise,
      createdAt: now,
    });

    insertLedgerEntryStmt.run({
      id: crypto.randomUUID(),
      transactionId,
      accountId: toAccountId,
      entryType: 'CREDIT',
      amountPaise,
      createdAt: now,
    });

    // Transactional Outbox: persist HMAC-signed webhook event atomically with the ledger
    let outboxId = null;
    if (webhookUrl) {
      outboxId = `wh-${crypto.randomUUID()}`;
      const payloadJson = JSON.stringify({
        event: 'settlement.completed',
        transactionId,
        fromAccountId,
        toAccountId,
        amountPaise,
        currency: 'INR',
        timestamp: now,
      });

      const hmacSignature = crypto
        .createHmac('sha256', WEBHOOK_SECRET)
        .update(payloadJson)
        .digest('hex');

      insertOutboxStmt.run({
        id: outboxId,
        transactionId,
        targetUrl: webhookUrl,
        payloadJson,
        hmacSignature,
        nextRetryAt: now,
      });
    }

    const responseBody = {
      status: 'COMPLETED',
      transactionId,
      fromAccountId,
      toAccountId,
      amountPaise,
      currency: 'INR',
      webhookOutboxId: outboxId,
      createdAt: now,
    };

    insertIdempotencyStmt.run({
      key: idempotencyKey,
      responseJson: JSON.stringify(responseBody),
      createdAt: now,
    });

    return responseBody;
  }
);
