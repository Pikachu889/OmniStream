const express = require('express');
const { optionalAuth } = require('../middleware/auth');
const {
  getRecommendations,
  refreshHomeRecommendations,
  getContextualSuggestions,
} = require('../services/recommendationService');
const { signContextGrant } = require('../services/milestoneEvidenceService');

const router = express.Router();

function createSuggestionsRateLimiter({ windowMs = 60_000, max = 60, maxKeys = 5000 } = {}) {
  const hits = new Map();
  let lastCleanupAt = 0;

  return function suggestionsRateLimitMiddleware(req, res, next) {
    const rawMax = process.env.RATE_LIMIT_MAX;
    const configuredMax = rawMax ? Number(rawMax) : NaN;
    const maxAllowed = Number.isFinite(configuredMax)
      ? (configuredMax <= 0 ? configuredMax : Math.min(configuredMax, max))
      : max;
    if (maxAllowed <= 0) return next();

    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    if (now - lastCleanupAt >= windowMs || hits.size >= maxKeys) {
      for (const [client, entry] of hits) {
        if (now >= entry.resetAt) hits.delete(client);
      }
      if (hits.size >= maxKeys) {
        const excess = hits.size - Math.floor(maxKeys * 0.8);
        let removed = 0;
        for (const client of hits.keys()) {
          hits.delete(client);
          removed += 1;
          if (removed >= excess) break;
        }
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

    return next();
  };
}

const suggestionsRateLimiter = createSuggestionsRateLimiter({ windowMs: 60_000, max: 60 });
const refreshRateLimiter = createSuggestionsRateLimiter({ windowMs: 60_000, max: 30 });

function setPrivateNoStoreHeaders(req, res, next) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Vary', 'Authorization');
  next();
}

function attachGrantToItem(item, userId) {
  const track = item?.track;
  if (!track) return { ...item };
  const token = signContextGrant({
    contextKind: 'recommendation',
    userId,
    masterTrackId: track.master_track_id ?? null,
    provider: track.provider ?? null,
    externalId: track.external_id ?? null,
  });
  return token ? { ...item, context_grant: token } : { ...item };
}

function attachRecommendationGrants(data, userId) {
  if (!data || !userId) return data;
  const grantFor = (item) => attachGrantToItem(item, userId);

  return {
    ...data,
    shelves: Array.isArray(data.shelves)
      ? data.shelves.map((shelf) => ({
        ...shelf,
        items: Array.isArray(shelf.items) ? shelf.items.map(grantFor) : [],
      }))
      : [],
    autoQueue: Array.isArray(data.autoQueue) ? data.autoQueue.map(grantFor) : [],
  };
}

function attachSuggestionGrants(data, userId) {
  if (!data || !userId) return data;
  return {
    ...data,
    items: Array.isArray(data.items)
      ? data.items.map((item) => attachGrantToItem(item, userId))
      : [],
  };
}

router.get('/', setPrivateNoStoreHeaders, optionalAuth, async (req, res, next) => {
  try {
    const data = await getRecommendations({
      userId: req.user?.user_id || null,
      limit: req.query.limit,
    });
    const body = req.user?.user_id ? attachRecommendationGrants(data, req.user.user_id) : data;
    return res.json(body);
  } catch (err) {
    next(err);
  }
});

router.post('/refresh', setPrivateNoStoreHeaders, refreshRateLimiter, optionalAuth, async (req, res, next) => {
  try {
    const data = await refreshHomeRecommendations({
      userId: req.user?.user_id || null,
      body: req.body,
    });
    const body = req.user?.user_id ? attachRecommendationGrants(data, req.user.user_id) : data;
    return res.json(body);
  } catch (err) {
    if (err?.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
    }
    return next(err);
  }
});

router.post('/suggestions', setPrivateNoStoreHeaders, suggestionsRateLimiter, optionalAuth, async (req, res, next) => {
  try {
    const data = await getContextualSuggestions({
      userId: req.user?.user_id || null,
      body: req.body,
    });
    const body = req.user?.user_id ? attachSuggestionGrants(data, req.user.user_id) : data;
    return res.json(body);
  } catch (err) {
    if (err?.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
    }
    return next(err);
  }
});

module.exports = router;
