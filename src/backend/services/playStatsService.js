const db = require('../config/db');
const { LRUCache } = require('../../dsa');
const spotifyAdapter = require('../providers/spotifyAdapter');
const spotifyPlayCountAdapter = require('../providers/spotifyPlayCountAdapter');
const youtubeAdapter = require('../providers/youtubeAdapter');
const soundcloudAdapter = require('../providers/soundcloudAdapter');

const REPORTED_COUNTS_CACHE_TTL_MS = 5 * 60 * 1000;
const YOUTUBE_CACHE_TTL_MS = 90 * 1000;
const SOUNDCLOUD_CACHE_TTL_MS = 150 * 1000;
const SPOTIFY_CACHE_TTL_MS = Math.max(spotifyPlayCountAdapter.POSITIVE_CACHE_TTL_MS || 900_000, 300_000);
const NEGATIVE_CACHE_TTL_MS = {
  YouTube: 120 * 1000,
  SoundCloud: 150 * 1000,
  Spotify: 120 * 1000,
};
const TRANSIENT_BACKOFF_BASE_MS = 20 * 1000;
const TRANSIENT_BACKOFF_JITTER_MS = 5 * 1000;
const RATE_LIMIT_FALLBACK_COOLDOWN_MS = 60 * 1000;
const UNCONFIGURED_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_YOUTUBE_COUNT_BATCHES = 2;
const MAX_YOUTUBE_COUNT_BATCH_SIZE = 50;

const reportedCountsCache = new LRUCache(500);
const youtubeCountDispatchOrder = new LRUCache(5000);
const inFlightByTarget = new Map();
const providerCooldownUntil = new Map();
let activeYoutubeCountBatches = 0;
let youtubeCountDispatchSequence = 0;

const VALID_PROVIDERS = new Set(['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload']);
const DECIMAL_STRING_RE = /^\d+$/;

function resetPlayStatsCache() {
  reportedCountsCache.clear();
  youtubeCountDispatchOrder.clear();
  youtubeCountDispatchSequence = 0;
  inFlightByTarget.clear();
  providerCooldownUntil.clear();
  spotifyPlayCountAdapter.resetSpotifyPlayCountCache();
}

function getPositiveTtlMs(provider) {
  if (provider === 'YouTube') return YOUTUBE_CACHE_TTL_MS;
  if (provider === 'SoundCloud') return SOUNDCLOUD_CACHE_TTL_MS;
  if (provider === 'Spotify') return SPOTIFY_CACHE_TTL_MS;
  return REPORTED_COUNTS_CACHE_TTL_MS;
}

function getNegativeTtlMs(provider) {
  return NEGATIVE_CACHE_TTL_MS[provider] || 120 * 1000;
}

function getDefaultCountKind(provider) {
  return provider === 'YouTube' ? 'views' : 'plays';
}

function addRateLimitJitter(baseMs) {
  const maxJitter = Math.min(10_000, Math.max(1_000, Math.floor(baseMs * 0.1)));
  return baseMs + Math.floor(Math.random() * maxJitter);
}

function computeTransientBackoffMs() {
  return TRANSIENT_BACKOFF_BASE_MS + Math.floor(Math.random() * TRANSIENT_BACKOFF_JITTER_MS);
}

function isProviderConfigured(provider) {
  if (provider === 'YouTube') return Boolean(youtubeAdapter.isSearchConfigured());
  if (provider === 'SoundCloud') return Boolean(soundcloudAdapter.isConfigured());
  if (provider === 'Spotify') return Boolean(spotifyPlayCountAdapter.isConfigured());
  return false;
}

function buildStatusEntry(provider, externalId, { status, asOf = null, nextCheckAtMs, retryAfterSeconds = null }) {
  const out = {
    provider,
    external_id: externalId,
    status,
    as_of: asOf || null,
    next_check_at: new Date(nextCheckAtMs).toISOString(),
  };
  if (status === 'rate_limited') {
    const fallbackSec = Math.max(1, Math.ceil((nextCheckAtMs - Date.now()) / 1000));
    out.retry_after_seconds =
      retryAfterSeconds != null && Number.isFinite(Number(retryAfterSeconds)) && Number(retryAfterSeconds) >= 1
        ? Math.ceil(Number(retryAfterSeconds))
        : fallbackSec;
  }
  return out;
}

function normalizeCountEntry(provider, externalId, raw) {
  if (!raw || raw.value == null) return null;
  if (raw.provider && raw.provider !== provider) return null;
  if (raw.external_id && String(raw.external_id).trim() !== externalId) return null;
  const valStr = String(raw.value).trim();
  if (!DECIMAL_STRING_RE.test(valStr)) return null;
  return {
    provider,
    external_id: externalId,
    kind: raw.kind || getDefaultCountKind(provider),
    value: valStr,
    as_of: raw.as_of || new Date(Date.now()).toISOString(),
  };
}

function extractCanonicalExternalId(provider, rawExternalId, streamUri = null) {
  const trimmed = String(rawExternalId || '').trim();
  if (provider === 'Spotify') {
    return spotifyAdapter.extractSpotifyTrackId(trimmed, streamUri || trimmed);
  }
  if (provider === 'YouTube') {
    return youtubeAdapter.extractYouTubeVideoId(trimmed, streamUri || trimmed);
  }
  if (provider === 'SoundCloud') {
    return /^\d+$/.test(trimmed) ? trimmed : null;
  }
  return null;
}

function canonicalizeSourceExternalId(provider, rawExternalId, streamUri = null) {
  return extractCanonicalExternalId(provider, rawExternalId, streamUri) || String(rawExternalId || '').trim();
}

function setProviderCooldown(provider, retryAfterSeconds = null) {
  const now = Date.now();
  const baseMs =
    retryAfterSeconds != null && Number.isFinite(Number(retryAfterSeconds)) && Number(retryAfterSeconds) > 0
      ? Math.ceil(Number(retryAfterSeconds)) * 1000
      : RATE_LIMIT_FALLBACK_COOLDOWN_MS;
  const targetUntil = now + addRateLimitJitter(baseMs);
  const existing = providerCooldownUntil.get(provider) || 0;
  const finalUntil = Math.max(existing, targetUntil);
  providerCooldownUntil.set(provider, finalUntil);
  return finalUntil;
}

async function fetchYoutubeViewCountsBounded(ids) {
  if (activeYoutubeCountBatches >= MAX_ACTIVE_YOUTUBE_COUNT_BATCHES) {
    // Keep existing values and retry later. Distinct IDs cannot bypass the provider-wide budget.
    const deferred = new Map();
    deferred.meta = { failedIds: new Set(ids) };
    return deferred;
  }

  // Alias expansion can exceed the request's input limit. Dispatch only one
  // upstream page and put unattempted/oldest IDs first on the next eligible poll.
  const ranked = ids.map((id) => ({ id, order: youtubeCountDispatchOrder.get(id) ?? 0 }));
  ranked.sort((a, b) => a.order - b.order);
  const dispatched = ranked.slice(0, MAX_YOUTUBE_COUNT_BATCH_SIZE).map(({ id }) => id);
  const deferred = ranked.slice(MAX_YOUTUBE_COUNT_BATCH_SIZE).map(({ id }) => id);
  youtubeCountDispatchSequence += 1;
  for (const id of dispatched) youtubeCountDispatchOrder.put(id, youtubeCountDispatchSequence);

  activeYoutubeCountBatches += 1;
  try {
    const counts = await youtubeAdapter.fetchVideoViewCounts(dispatched, { signal: AbortSignal.timeout(6000) });
    if (deferred.length === 0) return counts;

    // Deferred IDs use transient retry freshness, never the negative cache for a known miss.
    const meta = counts.meta || {};
    counts.meta = meta.rateLimited
      ? { ...meta, rateLimitedIds: new Set([...(meta.rateLimitedIds || []), ...deferred]) }
      : { ...meta, failedIds: new Set([...(meta.failedIds || []), ...deferred]) };
    return counts;
  } finally {
    activeYoutubeCountBatches -= 1;
  }
}

async function resolveProviderTargets(allTargets) {
  const resolvedByKey = new Map();
  const waitPromises = [];
  const toFetchByProvider = {
    Spotify: [],
    YouTube: [],
    SoundCloud: [],
  };
  const priorLastGoodByKey = new Map();
  const deferredByKey = new Map();
  const now = Date.now();

  for (const target of allTargets) {
    const { provider, external_id: externalId } = target;
    if (!provider || !externalId || provider === 'Local_Upload') continue;
    const key = `${provider}:${externalId}`;
    if (resolvedByKey.has(key) || deferredByKey.has(key)) continue;

    // 1. Check cache (do NOT discard lastGood on expiry)
    const cached = reportedCountsCache.get(key);
    if (cached && now < cached.expiresAt) {
      const effectiveStatus = cached.status === 'fresh' ? 'cached' : cached.status;
      const retrySec = effectiveStatus === 'rate_limited'
        ? Math.max(1, Math.ceil((cached.nextCheckAt - now) / 1000))
        : null;
      resolvedByKey.set(key, {
        entry: cached.status === 'unavailable' ? null : cached.lastGood,
        statusRecord: buildStatusEntry(provider, externalId, {
          status: effectiveStatus,
          asOf: cached.status === 'unavailable' ? null : (cached.lastGood?.as_of || null),
          nextCheckAtMs: cached.nextCheckAt,
          retryAfterSeconds: retrySec,
        }),
      });
      continue;
    }

    const priorLastGood = cached?.lastGood || null;

    // 2. Per-source singleflight deduplication
    if (inFlightByTarget.has(key)) {
      const inflightPromise = inFlightByTarget.get(key);
      waitPromises.push(
        inflightPromise.then((res) => {
          resolvedByKey.set(key, res);
        })
      );
      continue;
    }

    // 3. Unconfigured provider check
    if (!isProviderConfigured(provider)) {
      const nextCheckAtMs = now + UNCONFIGURED_CHECK_INTERVAL_MS;
      resolvedByKey.set(key, {
        entry: priorLastGood,
        statusRecord: buildStatusEntry(provider, externalId, {
          status: priorLastGood ? 'stale' : 'unavailable',
          asOf: priorLastGood?.as_of || null,
          nextCheckAtMs,
        }),
      });
      continue;
    }

    // 4. Provider-level cooldown check (retain lastGood if available)
    const cooldownEnd = providerCooldownUntil.get(provider) || 0;
    if (cooldownEnd > now) {
      const retryAfterSec = Math.max(1, Math.ceil((cooldownEnd - now) / 1000));
      reportedCountsCache.put(key, {
        lastGood: priorLastGood,
        status: 'rate_limited',
        expiresAt: cooldownEnd,
        nextCheckAt: cooldownEnd,
        retryAfterSeconds: retryAfterSec,
      });
      resolvedByKey.set(key, {
        entry: priorLastGood,
        statusRecord: buildStatusEntry(provider, externalId, {
          status: 'rate_limited',
          asOf: priorLastGood?.as_of || null,
          nextCheckAtMs: cooldownEnd,
          retryAfterSeconds: retryAfterSec,
        }),
      });
      continue;
    }

    // 5. Enqueue for upstream fetch and register singleflight deferred immediately
    let resolveTarget;
    const promise = new Promise((resolve) => {
      resolveTarget = resolve;
    });
    inFlightByTarget.set(key, promise);
    deferredByKey.set(key, resolveTarget);
    priorLastGoodByKey.set(key, priorLastGood);
    toFetchByProvider[provider].push(externalId);
    waitPromises.push(
      promise.then((res) => {
        resolvedByKey.set(key, res);
      })
    );
  }

  const runProviderBatch = async (provider, ids, fetcher) => {
    if (!ids.length) return;
    try {
      const map = await fetcher(ids);
      const completedAt = Date.now();
      const meta = map?.meta || null;
      const statusesMap = meta?.statuses instanceof Map ? meta.statuses : null;

      let cooldownEnd = providerCooldownUntil.get(provider) || 0;
      if (meta?.rateLimited) {
        cooldownEnd = setProviderCooldown(provider, meta.retryAfterSeconds ?? null);
      }

      for (const id of ids) {
        const key = `${provider}:${id}`;
        const priorLastGood = priorLastGoodByKey.get(key) || null;
        const rawVal = map instanceof Map ? map.get(id) : null;
        const normalizedEntry = normalizeCountEntry(provider, id, rawVal);
        const adapterStatus = statusesMap ? statusesMap.get(id) : null;

        let resultObj;

        if (adapterStatus) {
          const parsedNext = Date.parse(adapterStatus.next_check_at);
          const nextCheckAtMs = Number.isFinite(parsedNext) && parsedNext > completedAt
            ? parsedNext
            : completedAt + getPositiveTtlMs(provider);
          const st = adapterStatus.status;
          if (st === 'fresh' || st === 'cached') {
            const entry = normalizedEntry || priorLastGood;
            reportedCountsCache.put(key, {
              lastGood: entry,
              status: 'fresh',
              expiresAt: nextCheckAtMs,
              nextCheckAt: nextCheckAtMs,
              retryAfterSeconds: null,
            });
            resultObj = {
              entry,
              statusRecord: buildStatusEntry(provider, id, {
                status: st,
                asOf: entry?.as_of || adapterStatus.as_of || null,
                nextCheckAtMs,
              }),
            };
          } else if (st === 'rate_limited') {
            const effectiveEnd = Math.max(cooldownEnd, nextCheckAtMs);
            const retrySec = adapterStatus.retry_after_seconds || Math.max(1, Math.ceil((effectiveEnd - completedAt) / 1000));
            const retained = normalizedEntry || priorLastGood;
            reportedCountsCache.put(key, {
              lastGood: retained,
              status: 'rate_limited',
              expiresAt: effectiveEnd,
              nextCheckAt: effectiveEnd,
              retryAfterSeconds: retrySec,
            });
            resultObj = {
              entry: retained,
              statusRecord: buildStatusEntry(provider, id, {
                status: 'rate_limited',
                asOf: retained?.as_of || null,
                nextCheckAtMs: effectiveEnd,
                retryAfterSeconds: retrySec,
              }),
            };
          } else if (st === 'stale') {
            const retained = normalizedEntry || priorLastGood;
            const status = retained ? 'stale' : 'unavailable';
            reportedCountsCache.put(key, {
              lastGood: retained,
              status,
              expiresAt: nextCheckAtMs,
              nextCheckAt: nextCheckAtMs,
              retryAfterSeconds: null,
            });
            resultObj = {
              entry: retained,
              statusRecord: buildStatusEntry(provider, id, {
                status,
                asOf: retained?.as_of || null,
                nextCheckAtMs,
              }),
            };
          } else {
            // unavailable (deliberate miss or failure without lastGood)
            const retained = meta?.failedIds?.has(id) ? priorLastGood : null;
            const status = retained ? 'stale' : 'unavailable';
            reportedCountsCache.put(key, {
              lastGood: retained,
              status,
              expiresAt: nextCheckAtMs,
              nextCheckAt: nextCheckAtMs,
              retryAfterSeconds: null,
            });
            resultObj = {
              entry: retained,
              statusRecord: buildStatusEntry(provider, id, {
                status,
                asOf: retained?.as_of || null,
                nextCheckAtMs,
              }),
            };
          }
        } else if (normalizedEntry) {
          const ttlMs = getPositiveTtlMs(provider);
          const expiresAt = completedAt + ttlMs;
          reportedCountsCache.put(key, {
            lastGood: normalizedEntry,
            status: 'fresh',
            expiresAt,
            nextCheckAt: expiresAt,
            retryAfterSeconds: null,
          });
          resultObj = {
            entry: normalizedEntry,
            statusRecord: buildStatusEntry(provider, id, {
              status: 'fresh',
              asOf: normalizedEntry.as_of,
              nextCheckAtMs: expiresAt,
            }),
          };
        } else if (
          meta?.rateLimitedIds?.has(id)
          || (meta?.rateLimited && !meta?.missingIds?.has(id) && !meta?.failedIds?.has(id))
        ) {
          const effectiveEnd = cooldownEnd > completedAt
            ? cooldownEnd
            : setProviderCooldown(provider, meta?.retryAfterSeconds ?? null);
          const retrySec = Math.max(1, Math.ceil((effectiveEnd - completedAt) / 1000));
          reportedCountsCache.put(key, {
            lastGood: priorLastGood,
            status: 'rate_limited',
            expiresAt: effectiveEnd,
            nextCheckAt: effectiveEnd,
            retryAfterSeconds: retrySec,
          });
          resultObj = {
            entry: priorLastGood,
            statusRecord: buildStatusEntry(provider, id, {
              status: 'rate_limited',
              asOf: priorLastGood?.as_of || null,
              nextCheckAtMs: effectiveEnd,
              retryAfterSeconds: retrySec,
            }),
          };
        } else if (
          meta?.failedIds?.has(id)
          || (meta && meta.ok === false && !meta?.missingIds?.has(id))
        ) {
          // Transient failure: retain lastGood as stale, short backoff + jitter, NO provider cooldown
          const backoffMs = computeTransientBackoffMs();
          const nextCheckAtMs = completedAt + backoffMs;
          const status = priorLastGood ? 'stale' : 'unavailable';
          reportedCountsCache.put(key, {
            lastGood: priorLastGood,
            status,
            expiresAt: nextCheckAtMs,
            nextCheckAt: nextCheckAtMs,
            retryAfterSeconds: null,
          });
          resultObj = {
            entry: priorLastGood,
            statusRecord: buildStatusEntry(provider, id, {
              status,
              asOf: priorLastGood?.as_of || null,
              nextCheckAtMs,
            }),
          };
        } else {
          // Deliberate miss (upstream succeeded without count for this ID): negative cache TTL, NO provider cooldown
          const negTtlMs = getNegativeTtlMs(provider);
          const nextCheckAtMs = completedAt + negTtlMs;
          reportedCountsCache.put(key, {
            lastGood: null,
            status: 'unavailable',
            expiresAt: nextCheckAtMs,
            nextCheckAt: nextCheckAtMs,
            retryAfterSeconds: null,
          });
          resultObj = {
            entry: null,
            statusRecord: buildStatusEntry(provider, id, {
              status: 'unavailable',
              asOf: null,
              nextCheckAtMs,
            }),
          };
        }

        deferredByKey.get(key)(resultObj);
      }
    } catch (err) {
      const failedAt = Date.now();
      const isRateLimited =
        err?.code === 'RATE_LIMITED'
        || err?.code === 'QUOTA_EXCEEDED'
        || err?.statusCode === 429;

      if (isRateLimited) {
        const cooldownEnd = setProviderCooldown(provider, err?.retryAfterSeconds ?? null);
        const retrySec = Math.max(1, Math.ceil((cooldownEnd - failedAt) / 1000));
        for (const id of ids) {
          const key = `${provider}:${id}`;
          const priorLastGood = priorLastGoodByKey.get(key) || null;
          reportedCountsCache.put(key, {
            lastGood: priorLastGood,
            status: 'rate_limited',
            expiresAt: cooldownEnd,
            nextCheckAt: cooldownEnd,
            retryAfterSeconds: retrySec,
          });
          deferredByKey.get(key)({
            entry: priorLastGood,
            statusRecord: buildStatusEntry(provider, id, {
              status: 'rate_limited',
              asOf: priorLastGood?.as_of || null,
              nextCheckAtMs: cooldownEnd,
              retryAfterSeconds: retrySec,
            }),
          });
        }
      } else {
        const backoffMs = computeTransientBackoffMs();
        const nextCheckAtMs = failedAt + backoffMs;
        for (const id of ids) {
          const key = `${provider}:${id}`;
          const priorLastGood = priorLastGoodByKey.get(key) || null;
          const status = priorLastGood ? 'stale' : 'unavailable';
          reportedCountsCache.put(key, {
            lastGood: priorLastGood,
            status,
            expiresAt: nextCheckAtMs,
            nextCheckAt: nextCheckAtMs,
            retryAfterSeconds: null,
          });
          deferredByKey.get(key)({
            entry: priorLastGood,
            statusRecord: buildStatusEntry(provider, id, {
              status,
              asOf: priorLastGood?.as_of || null,
              nextCheckAtMs,
            }),
          });
        }
      }
    } finally {
      for (const id of ids) {
        inFlightByTarget.delete(`${provider}:${id}`);
      }
    }
  };

  const fetchTasks = [];
  if (toFetchByProvider.Spotify.length > 0) {
    fetchTasks.push(
      runProviderBatch('Spotify', toFetchByProvider.Spotify, (ids) =>
        spotifyPlayCountAdapter.fetchTrackPlayCounts(ids, { signal: AbortSignal.timeout(8000) })
      )
    );
  }
  if (toFetchByProvider.YouTube.length > 0) {
    fetchTasks.push(
      runProviderBatch('YouTube', toFetchByProvider.YouTube, fetchYoutubeViewCountsBounded)
    );
  }
  if (toFetchByProvider.SoundCloud.length > 0) {
    fetchTasks.push(
      runProviderBatch('SoundCloud', toFetchByProvider.SoundCloud, (ids) =>
        soundcloudAdapter.fetchTrackPlayCounts(ids, { signal: AbortSignal.timeout(6000) })
      )
    );
  }

  if (fetchTasks.length > 0 || waitPromises.length > 0) {
    await Promise.allSettled([...fetchTasks, ...waitPromises]);
  }

  return resolvedByKey;
}

async function getTrackPlayCounts({ tracks = [], userId = null, includeReported = true } = {}) {
  if (typeof includeReported !== 'boolean') {
    const err = new Error('include_reported must be a boolean');
    err.statusCode = 400;
    throw err;
  }
  if (!Array.isArray(tracks) || tracks.length > 50) {
    const err = new Error('tracks must be an array of at most 50 entries');
    err.statusCode = 400;
    throw err;
  }
  if (tracks.length === 0) {
    return { local_as_of: new Date(Date.now()).toISOString(), counts: [] };
  }

  const normalized = tracks.map((entry) => {
    const rawMtId = entry?.master_track_id != null ? Number(entry.master_track_id) : null;
    const masterTrackId = Number.isInteger(rawMtId) && rawMtId > 0 ? rawMtId : null;
    const provider = typeof entry?.provider === 'string' && VALID_PROVIDERS.has(entry.provider)
      ? entry.provider
      : null;
    const externalId = typeof entry?.external_id === 'string' && entry.external_id.trim()
      ? entry.external_id.trim().slice(0, 255)
      : null;

    if (masterTrackId == null && !(provider && externalId)) {
      const err = new Error('Each track entry must include master_track_id or both provider and external_id');
      err.statusCode = 400;
      throw err;
    }

    const key = masterTrackId != null
      ? `mt:${masterTrackId}`
      : `${provider}:${externalId}`;
    return {
      key,
      master_track_id: masterTrackId,
      provider,
      external_id: externalId,
    };
  });

  // 1. Resolve canonical master_track_id for live (provider, external_id) entries if already cataloged
  const livePairs = [];
  const seenPairs = new Set();
  const enqueueLivePair = (provider, externalId) => {
    const pairKey = `${provider}:${externalId}`;
    if (seenPairs.has(pairKey)) return;
    seenPairs.add(pairKey);
    livePairs.push({ provider, external_id: externalId, pairKey });
  };
  for (const item of normalized) {
    if (item.master_track_id == null && item.provider && item.external_id) {
      enqueueLivePair(item.provider, item.external_id);
      const canonical = extractCanonicalExternalId(item.provider, item.external_id);
      if (canonical && canonical !== item.external_id) {
        enqueueLivePair(item.provider, canonical);
      }
    }
  }

  const pairToMasterId = new Map();
  if (livePairs.length > 0) {
    try {
      const clauses = livePairs.map(() => '(ps.platform = ? AND ps.external_track_id = ?)').join(' OR ');
      const pairParams = livePairs.flatMap((p) => [p.provider, p.external_id]);
      const rows = await db.query(
        `SELECT ps.platform, ps.external_track_id, ps.master_track_id
         FROM Platform_Sources ps
         INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
         WHERE mt.status = 'Active' AND mt.is_demo = FALSE AND ps.is_available = TRUE AND (${clauses})`,
        pairParams
      );
      for (const row of rows || []) {
        pairToMasterId.set(`${row.platform}:${row.external_track_id}`, Number(row.master_track_id));
      }
    } catch {
      // Non-fatal fallback if lookup unavailable
    }
  }

  const resolveMasterIdForItem = (item) => {
    if (item.master_track_id != null) return item.master_track_id;
    if (!item.provider || !item.external_id) return null;
    const direct = pairToMasterId.get(`${item.provider}:${item.external_id}`);
    if (direct != null) return direct;
    const canonical = extractCanonicalExternalId(item.provider, item.external_id);
    if (canonical && canonical !== item.external_id) {
      return pairToMasterId.get(`${item.provider}:${canonical}`) ?? null;
    }
    return null;
  };

  // 2. Enforce private upload ownership across all candidate master_track_ids (fail-closed)
  const candidateMasterIds = new Set();
  for (const item of normalized) {
    const resolved = resolveMasterIdForItem(item);
    if (resolved != null) candidateMasterIds.add(resolved);
  }

  const blockedMasterIds = new Set();
  if (candidateMasterIds.size > 0) {
    const ids = [...candidateMasterIds];
    const placeholders = ids.map(() => '?').join(', ');
    try {
      const uploadRows = await db.query(
        `SELECT master_track_id, owner_id FROM Local_Uploads WHERE master_track_id IN (${placeholders})`,
        ids
      );
      for (const row of uploadRows || []) {
        if (!userId || Number(row.owner_id) !== Number(userId)) {
          blockedMasterIds.add(Number(row.master_track_id));
        }
      }
    } catch {
      // A failed ownership check cannot authorize a count lookup.
      for (const id of ids) blockedMasterIds.add(id);
    }
  }

  const accessibleMasterIds = [...candidateMasterIds].filter((id) => !blockedMasterIds.has(id));

  // 3. Query qualified OmniStream local_listens for active non-demo master_track_ids
  const localCountsByMaster = new Map();
  if (accessibleMasterIds.length > 0) {
    const placeholders = accessibleMasterIds.map(() => '?').join(', ');
    const rows = await db.query(
      `SELECT lh.master_track_id, COUNT(*) AS local_listens
       FROM Listening_History lh
       WHERE lh.occurrence_id IS NOT NULL
         AND lh.master_track_id IN (${placeholders})
         AND EXISTS (
           SELECT 1 FROM Master_Tracks mt
           WHERE mt.master_track_id = lh.master_track_id
             AND mt.status = 'Active'
             AND mt.is_demo = FALSE
         )
       GROUP BY lh.master_track_id`,
      accessibleMasterIds
    );
    for (const row of rows || []) {
      localCountsByMaster.set(Number(row.master_track_id), Number(row.local_listens) || 0);
    }
  }

  // 4. Gather verified/available linked Platform_Sources for accessible active non-demo master tracks
  const sourcesByMaster = new Map();
  const aliasKeysByMaster = new Map();
  const addMasterSource = (mtId, provider, rawExternalId, streamUri = null) => {
    const extId = String(rawExternalId || '').trim();
    if (!provider || !extId || provider === 'Local_Upload') return;
    if (!sourcesByMaster.has(mtId)) sourcesByMaster.set(mtId, []);
    if (!aliasKeysByMaster.has(mtId)) aliasKeysByMaster.set(mtId, new Set());
    const aliasSet = aliasKeysByMaster.get(mtId);
    const exactKey = `${provider}:${extId}`;
    if (!aliasSet.has(exactKey)) {
      aliasSet.add(exactKey);
      sourcesByMaster.get(mtId).push({
        provider,
        external_id: extId,
        stream_uri: streamUri || null,
      });
    }
    const canonicalId = canonicalizeSourceExternalId(provider, extId, streamUri);
    if (canonicalId && canonicalId !== extId) {
      aliasSet.add(`${provider}:${canonicalId}`);
    }
  };

  if (accessibleMasterIds.length > 0) {
    const placeholders = accessibleMasterIds.map(() => '?').join(', ');
    try {
      const srcRows = await db.query(
        `SELECT master_track_id, platform, external_track_id, stream_uri
         FROM Platform_Sources
         WHERE master_track_id IN (${placeholders})
           AND platform IN ('Spotify', 'YouTube', 'SoundCloud')
           AND is_available = TRUE
           AND EXISTS (
             SELECT 1 FROM Master_Tracks mt
             WHERE mt.master_track_id = Platform_Sources.master_track_id
               AND mt.status = 'Active'
               AND mt.is_demo = FALSE
           )
         ORDER BY FIELD(platform, 'Spotify', 'YouTube', 'SoundCloud'), source_id ASC`,
        accessibleMasterIds
      );
      for (const row of srcRows || []) {
        addMasterSource(Number(row.master_track_id), row.platform, row.external_track_id, row.stream_uri);
      }
    } catch {
      // Non-fatal
    }
  }

  const accessibleMasterSet = new Set(accessibleMasterIds);
  for (const [pairKey, mtId] of pairToMasterId.entries()) {
    if (!accessibleMasterSet.has(mtId)) continue;
    const sep = pairKey.indexOf(':');
    if (sep > 0) {
      addMasterSource(mtId, pairKey.slice(0, sep), pairKey.slice(sep + 1), null);
    }
  }

  // 5. Query disjoint historical qualified listens (master_track_id IS NULL)
  const nullMasterPairs = [];
  const seenNullMasterPairs = new Set();
  const enqueueNullMasterPair = (provider, externalId) => {
    if (!provider || !externalId || provider === 'Local_Upload') return;
    const pk = `${provider}:${externalId}`;
    if (seenNullMasterPairs.has(pk)) return;
    seenNullMasterPairs.add(pk);
    nullMasterPairs.push({ provider, external_id: externalId });
  };

  for (const mtId of accessibleMasterIds) {
    for (const pairKey of aliasKeysByMaster.get(mtId) || []) {
      const sep = pairKey.indexOf(':');
      if (sep > 0) {
        enqueueNullMasterPair(pairKey.slice(0, sep), pairKey.slice(sep + 1));
      }
    }
  }

  for (const item of normalized) {
    const resolvedMasterId = resolveMasterIdForItem(item);
    if (resolvedMasterId == null && item.provider && item.external_id) {
      enqueueNullMasterPair(item.provider, item.external_id);
      const canonical = extractCanonicalExternalId(item.provider, item.external_id);
      if (canonical && canonical !== item.external_id) {
        enqueueNullMasterPair(item.provider, canonical);
      }
    }
  }

  const localCountsByLivePair = new Map();
  if (nullMasterPairs.length > 0) {
    const clauses = nullMasterPairs.map(() => '(source_used = ? AND external_id = ?)').join(' OR ');
    const params = nullMasterPairs.flatMap((p) => [p.provider, p.external_id]);
    const rows = await db.query(
      `SELECT source_used, external_id, COUNT(*) AS local_listens
       FROM Listening_History
       WHERE occurrence_id IS NOT NULL
         AND master_track_id IS NULL
         AND (${clauses})
       GROUP BY source_used, external_id`,
      params
    );
    for (const row of rows || []) {
      localCountsByLivePair.set(`${row.source_used}:${row.external_id}`, Number(row.local_listens) || 0);
    }
  }

  const localAsOf = new Date(Date.now()).toISOString();

  // 6. Gather provider targets and fetch per-provider reported_counts only when includeReported === true
  const allTargets = [];
  const entrySources = normalized.map((item) => {
    const resolvedMasterId = resolveMasterIdForItem(item);

    if (resolvedMasterId != null && blockedMasterIds.has(resolvedMasterId)) {
      return { item, resolvedMasterId, blocked: true, providerTargets: [] };
    }

    if (!includeReported) {
      return { item, resolvedMasterId, blocked: false, providerTargets: [] };
    }

    const targets = [];
    const seenTarget = new Set();
    const addTarget = (provider, rawExtId, streamUri = null) => {
      if (provider === 'Local_Upload') return;
      const canonicalId = extractCanonicalExternalId(provider, rawExtId, streamUri);
      if (!canonicalId || seenTarget.has(`${provider}:${canonicalId}`)) return;
      seenTarget.add(`${provider}:${canonicalId}`);
      const t = { provider, external_id: canonicalId };
      targets.push(t);
      allTargets.push(t);
    };

    if (resolvedMasterId != null) {
      for (const src of sourcesByMaster.get(resolvedMasterId) || []) {
        addTarget(src.provider, src.external_id, src.stream_uri);
      }
    } else if (item.provider && item.external_id) {
      addTarget(item.provider, item.external_id);
    }

    return { item, resolvedMasterId, blocked: false, providerTargets: targets };
  });

  const resolvedTargets = includeReported && allTargets.length > 0
    ? await resolveProviderTargets(allTargets)
    : new Map();

  // 7. Assemble response with strict separation of local_listens, reported_counts, and reported_status
  const counts = entrySources.map(({ item, resolvedMasterId, blocked, providerTargets }) => {
    if (blocked) {
      return {
        key: item.key,
        master_track_id: item.master_track_id,
        provider: item.provider,
        external_id: item.external_id,
        local_listens: 0,
        local_as_of: localAsOf,
        reported_counts: [],
        reported_status: [],
      };
    }

    let localListens = 0;
    if (resolvedMasterId != null) {
      localListens += localCountsByMaster.get(resolvedMasterId) || 0;
      for (const pairKey of aliasKeysByMaster.get(resolvedMasterId) || []) {
        localListens += localCountsByLivePair.get(pairKey) || 0;
      }
    } else if (item.provider && item.external_id) {
      localListens += localCountsByLivePair.get(`${item.provider}:${item.external_id}`) || 0;
      const canonical = extractCanonicalExternalId(item.provider, item.external_id);
      if (canonical && canonical !== item.external_id) {
        localListens += localCountsByLivePair.get(`${item.provider}:${canonical}`) || 0;
      }
    }

    const reportedCounts = [];
    const reportedStatus = [];
    if (includeReported) {
      for (const target of providerTargets) {
        const targetKey = `${target.provider}:${target.external_id}`;
        const resolved = resolvedTargets.get(targetKey);
        if (!resolved) continue;
        if (resolved.entry && resolved.entry.value != null) {
          const valStr = String(resolved.entry.value).trim();
          if (DECIMAL_STRING_RE.test(valStr)) {
            reportedCounts.push({
              provider: resolved.entry.provider,
              external_id: resolved.entry.external_id,
              kind: resolved.entry.kind,
              value: valStr,
              as_of: resolved.entry.as_of,
            });
          }
        }
        if (resolved.statusRecord) {
          reportedStatus.push(resolved.statusRecord);
        }
      }
    }

    return {
      key: item.key,
      master_track_id: item.master_track_id != null ? item.master_track_id : resolvedMasterId,
      provider: item.provider,
      external_id: item.external_id,
      local_listens: localListens,
      local_as_of: localAsOf,
      reported_counts: reportedCounts,
      reported_status: reportedStatus,
    };
  });

  return {
    local_as_of: localAsOf,
    counts,
  };
}

module.exports = {
  REPORTED_COUNTS_CACHE_TTL_MS,
  YOUTUBE_CACHE_TTL_MS,
  SOUNDCLOUD_CACHE_TTL_MS,
  SPOTIFY_CACHE_TTL_MS,
  NEGATIVE_CACHE_TTL_MS,
  TRANSIENT_BACKOFF_BASE_MS,
  RATE_LIMIT_FALLBACK_COOLDOWN_MS,
  resetPlayStatsCache,
  getTrackPlayCounts,
};
