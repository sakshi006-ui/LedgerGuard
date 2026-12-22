import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db, { initDb, getAllAccountBalances } from './src/db.js';
import { idempotencyMiddleware } from './src/idempotencyMiddleware.js';
import { executeTransfer } from './src/ledgerService.js';
import { startWebhookWorker } from './src/webhookWorker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Initialize SQLite schema and auto-seed accounts before accepting traffic
initDb();

// In-memory toggle for simulating partner webhook outages in demos
let mockPartnerFail = false;

app.get('/health', (_req, res) => {
  const accounts = getAllAccountBalances();
  res.json({
    status: 'ok',
    service: 'LedgerGuard',
    accountCount: accounts.length,
    accounts,
  });
});

app.get('/api/accounts', (_req, res) => {
  res.json({ accounts: getAllAccountBalances() });
});

app.post('/api/transfers', idempotencyMiddleware, (req, res) => {
  try {
    const { fromAccountId, toAccountId, amountPaise, webhookUrl } = req.body ?? {};

    const result = executeTransfer({
      idempotencyKey: req.idempotencyKey,
      fromAccountId,
      toAccountId,
      amountPaise,
      webhookUrl,
    });

    return res.status(201).json(result);
  } catch (err) {
    const status = err.statusCode || 500;
    return res.status(status).json({ error: err.message });
  }
});

// --- Outbox & Dead-Letter Queue (DLQ) Inspection & Replay ---

app.get('/api/outbox', (_req, res) => {
  const ledgerEntries = db
    .prepare('SELECT * FROM ledger_entries ORDER BY createdAt DESC')
    .all();
  const outbox = db
    .prepare('SELECT * FROM webhook_outbox ORDER BY nextRetryAt DESC')
    .all();
  const deadLetterQueue = outbox.filter((item) => item.status === 'DEAD_LETTER');

  res.json({
    ledgerEntries,
    outbox,
    deadLetterQueue,
  });
});

app.post('/api/outbox/:id/replay', (req, res) => {
  const { id } = req.params;
  const item = db.prepare('SELECT * FROM webhook_outbox WHERE id = ?').get(id);

  if (!item) {
    return res.status(404).json({ error: `Outbox item not found: ${id}` });
  }
  if (item.status !== 'DEAD_LETTER') {
    return res.status(409).json({
      error: `Only DEAD_LETTER items can be replayed (current status: ${item.status})`,
    });
  }

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE webhook_outbox
    SET status = 'PENDING', attemptCount = 0, nextRetryAt = ?, lastError = NULL
    WHERE id = ?
  `).run(now, id);

  const updated = db.prepare('SELECT * FROM webhook_outbox WHERE id = ?').get(id);
  return res.json({ status: 'REQUEUED', item: updated });
});

// --- Built-in Mock Partner Webhook Simulator ---

app.get('/api/mock-partner/status', (_req, res) => {
  res.json({
    mockPartnerFail,
    mode: mockPartnerFail ? '503 Service Unavailable' : '200 OK',
  });
});

app.post('/api/mock-partner/toggle-fail', (_req, res) => {
  mockPartnerFail = !mockPartnerFail;
  res.json({
    mockPartnerFail,
    mode: mockPartnerFail ? '503 Service Unavailable' : '200 OK',
  });
});

app.post('/api/mock-partner-webhook', (req, res) => {
  if (mockPartnerFail) {
    return res.status(503).json({
      error: 'Simulated partner webhook outage',
    });
  }

  const signature = req.get('X-LedgerGuard-Signature');
  const expectedSig = crypto
    .createHmac('sha256', 'bny-secret-key')
    .update(JSON.stringify(req.body))
    .digest('hex');

  return res.status(200).json({
    received: true,
    transactionId: req.get('X-Transaction-Id'),
    signatureVerified: signature === expectedSig,
  });
});

app.listen(PORT, () => {
  console.log(`LedgerGuard server listening on http://localhost:${PORT}`);
  startWebhookWorker();
});
