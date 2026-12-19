function createRateLimiter({ windowMs = 60_000, max = 120 } = {}) {
  const hits = new Map();
  let lastCleanupAt = 0;

  return function rateLimitMiddleware(req, res, next) {
    const rawMax = process.env.RATE_LIMIT_MAX;
    const configuredMax = rawMax ? Number(rawMax) : NaN;
    const maxAllowed = Number.isFinite(configuredMax) ? configuredMax : max;
    if (maxAllowed <= 0) return next();

    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    if (now - lastCleanupAt >= windowMs) {
      for (const [client, entry] of hits) {
        if (now >= entry.resetAt) hits.delete(client);
      }
      lastCleanupAt = now;
    }

    let entry = hits.get(key);

    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(maxAllowed - entry.count, 0);
    res.setHeader('X-RateLimit-Limit', String(maxAllowed));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (entry.count > maxAllowed) {
      const retryAfter = Math.max(Math.ceil((entry.resetAt - now) / 1000), 1);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: 'Too many requests; please try again later',
        retry_after_seconds: retryAfter,
      });
    }

    next();
  };
}

module.exports = { createRateLimiter };
