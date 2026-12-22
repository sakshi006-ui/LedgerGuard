import db from './db.js';

const findIdempotencyKeyStmt = db.prepare(`
  SELECT status, responseJson
  FROM idempotency_keys
  WHERE key = ?
`);

/**
 * Express middleware that enforces idempotent execution using the
 * `Idempotency-Key` request header.
 */
export function idempotencyMiddleware(req, res, next) {
  const key = req.get('Idempotency-Key')?.trim();

  if (!key) {
    return res.status(400).json({
      error: 'Missing required Idempotency-Key header',
    });
  }

  const existing = findIdempotencyKeyStmt.get(key);

  if (existing) {
    if (existing.status === 'COMPLETED' && existing.responseJson) {
      res.set('X-Idempotent-Replay', 'true');
      return res.status(200).json(JSON.parse(existing.responseJson));
    }

    return res.status(409).json({
      error: 'A transfer with this Idempotency-Key is already processing',
    });
  }

  req.idempotencyKey = key;
  next();
}
