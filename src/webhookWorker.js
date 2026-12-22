import db from './db.js';

const POLL_INTERVAL_MS = 2000;
const MAX_ATTEMPTS = 3;
const BACKOFF_SECONDS = [2, 6, 18];

const selectDueJobsStmt = db.prepare(`
  SELECT id, transactionId, targetUrl, payloadJson, hmacSignature, attemptCount
  FROM webhook_outbox
  WHERE status = 'PENDING' AND nextRetryAt <= ?
  ORDER BY nextRetryAt ASC
  LIMIT 10
`);

const markDeliveredStmt = db.prepare(`
  UPDATE webhook_outbox
  SET status = 'DELIVERED', attemptCount = ?, lastError = NULL
  WHERE id = ?
`);

const markDeadLetterStmt = db.prepare(`
  UPDATE webhook_outbox
  SET status = 'DEAD_LETTER', attemptCount = ?, lastError = ?
  WHERE id = ?
`);

const scheduleRetryStmt = db.prepare(`
  UPDATE webhook_outbox
  SET attemptCount = ?, nextRetryAt = ?, lastError = ?
  WHERE id = ?
`);

async function deliverWebhook(job) {
  const nextAttempt = job.attemptCount + 1;

  try {
    const response = await fetch(job.targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-LedgerGuard-Signature': job.hmacSignature,
        'X-Transaction-Id': job.transactionId,
      },
      body: job.payloadJson,
      signal: AbortSignal.timeout(5000),
    });

    if (response.ok) {
      markDeliveredStmt.run(nextAttempt, job.id);
      return;
    }

    throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
  } catch (err) {
    const errorMessage = err?.message || 'Unknown delivery error';

    if (nextAttempt >= MAX_ATTEMPTS) {
      markDeadLetterStmt.run(nextAttempt, errorMessage, job.id);
      return;
    }

    const delaySec = BACKOFF_SECONDS[nextAttempt - 1] ?? 18;
    const nextRetryAt = new Date(Date.now() + delaySec * 1000).toISOString();
    scheduleRetryStmt.run(nextAttempt, nextRetryAt, errorMessage, job.id);
  }
}

let isPolling = false;

/**
 * Processes due PENDING webhooks once. Guarded to prevent overlapping ticks.
 */
export async function processDueWebhooks() {
  if (isPolling) return;
  isPolling = true;

  try {
    const now = new Date().toISOString();
    const jobs = selectDueJobsStmt.all(now);
    for (const job of jobs) {
      await deliverWebhook(job);
    }
  } finally {
    isPolling = false;
  }
}

/**
 * Starts the 2-second background polling loop for transactional outbox delivery.
 */
export function startWebhookWorker() {
  const timer = setInterval(() => {
    processDueWebhooks().catch((err) => {
      console.error('Webhook worker error:', err);
    });
  }, POLL_INTERVAL_MS);

  timer.unref();
  return timer;
}
