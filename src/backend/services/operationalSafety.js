const db = require('../config/db');

const refreshLocks = new Map();

async function withTokenRefreshLock(lockKey, fn) {
  if (refreshLocks.has(lockKey)) {
    return refreshLocks.get(lockKey);
  }
  const promise = Promise.resolve()
    .then(fn)
    .finally(() => {
      refreshLocks.delete(lockKey);
    });
  refreshLocks.set(lockKey, promise);
  return promise;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetryBackoff(fn, { maxRetries = 2, baseDelayMs = 100, jitterMs = 50, maxWaitMs = 2000 } = {}) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const isTransient =
        err.code === 'NETWORK_ERROR' ||
        err.code === 'TIMEOUT' ||
        (err.code === 'UPSTREAM_ERROR' && err.statusCode >= 500) ||
        err.code === 'RATE_LIMITED';

      if (!isTransient || err.code === 'QUOTA_EXCEEDED' || attempt >= maxRetries) {
        throw err;
      }

      let delay;
      if (err.code === 'RATE_LIMITED' && err.retryAfterSeconds != null) {
        if (err.retryAfterSeconds * 1000 > maxWaitMs) {
          throw err;
        }
        delay = err.retryAfterSeconds * 1000;
      } else {
        const jitter = Math.floor(Math.random() * jitterMs);
        delay = baseDelayMs * Math.pow(2, attempt) + jitter;
      }
      attempt += 1;
      await sleep(delay);
    }
  }
}

async function recordAuditLog({
  userId = null,
  action,
  resourceType,
  resourceId = null,
  outcome = 'Success',
  detail = null,
}) {
  try {
    await db.query(
      `INSERT INTO Audit_Logs (user_id, action, resource_type, resource_id, outcome, detail)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        userId,
        String(action).slice(0, 80),
        String(resourceType).slice(0, 60),
        resourceId != null ? String(resourceId).slice(0, 80) : null,
        outcome,
        detail ? String(detail).slice(0, 500) : null,
      ]
    );
  } catch {
    // Non-fatal so audit logging never breaks primary operations or unit mocks
  }
}

module.exports = {
  withTokenRefreshLock,
  withRetryBackoff,
  recordAuditLog,
};
