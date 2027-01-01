const db = require('../config/db');
const { ADAPTERS, normalizeArtworkUrl } = require('../providers');
const { normalizeCanonicalGenre } = require('../providers/baseAdapter');
const { LRUCache } = require('../../dsa');
const { normalizeText, cleanArtistName } = require('./trackMatcher');
const {
  MAX_PAGE,
  splitArtistTokens,
  stripFeatFromTitle,
  normalizeTrackDescriptor,
  areTracksAliases,
  isAliasedToAny,
} = require('./suggestionHelpers');

const DISCOVERY_PROVIDERS = ['Spotify', 'SoundCloud', 'YouTube'];
const RAW_CACHE_TTL_MS = 5 * 60 * 1000;
const STALE_POOL_TTL_MS = 30 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 4000;
const BUDGET_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_YT_DAILY_CAP = 80;
const MAX_YT_DAILY_CAP = 100;
const DEFAULT_PROVIDER_HOURLY_CAPS = {
  Spotify: 300,
  SoundCloud: 200,
};
const DEFAULT_USER_HOURLY_CAPS = {
  Spotify: 40,
  SoundCloud: 30,
  YouTube: 12,
};
const DEFAULT_SEED_HOURLY_CAPS = {
  Spotify: 10,
  SoundCloud: 8,
  YouTube: 4,
};

const MIN_MUSIC_DURATION_MS = 45_000;
const MAX_MUSIC_DURATION_MS = 15 * 60 * 1000;

const JUNK_TITLE_RE = /\b(?:karaoke|tribute|cover(?:\s+version|\s+by)?|sped[\s-]*up|speed[\s-]*up|nightcore|slowed(?:\s*(?:\+|&|and)?\s*reverb)?|8d\s+audio|bass\s+boosted|reaction|interview|podcast|shorts|#shorts|lyric(?:s)?\s+video|fan\s+made|ringtone|tutorial|guitar\s+lesson|piano\s+lesson|how\s+to\s+play|behind\s+the\s+scenes|making\s+of|unboxing|teaser|trailer|gameplay)\b/i;
const JUNK_ARTIST_RE = /\b(?:karaoke|tribute|cover\s+band|lyrics?|reaction|podcast|tutorials?)\b/i;

const ERROR_PROVIDER_STATUSES = new Set([
  'rate_limited',
  'quota_exceeded',
  'unsupported',
  'auth_error',
  'timeout',
  'unavailable',
]);

const COLD_START_DISCOVERY_GENRES = [
  'Synthwave',
  'Indie Pop',
  'Alternative Rock',
  'Electronic',
  'R&B',
  'Dream Pop',
];

const YOUTUBE_QUERY_VARIANTS = [
  'official audio',
  'music',
  'indie tracks',
  'new music',
];

// Process-scoped public discovery caches, singleflight, cooldowns, and budgets
const rawPublicCache = new LRUCache(240);
const staleScopeIndex = new Map();
const inFlightRequests = new Map();
const providerCooldowns = new Map();
const providerHourlyUsage = new Map();
const userProviderUsage = new Map();
const seedProviderUsage = new Map();
const youtubePageTokens = new LRUCache(200);
let youtubeDailyUsage = { dayKey: '', count: 0 };

function resetSimilarityDiscoveryState() {
  rawPublicCache.clear();
  staleScopeIndex.clear();
  inFlightRequests.clear();
  providerCooldowns.clear();
  providerHourlyUsage.clear();
  userProviderUsage.clear();
  seedProviderUsage.clear();
  youtubePageTokens.clear();
  youtubeDailyUsage = { dayKey: '', count: 0 };
}

function getYoutubeDailyCap() {
  const raw = process.env.YOUTUBE_DISCOVERY_DAILY_CAP;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_YT_DAILY_CAP;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_YT_DAILY_CAP;
  return Math.min(Math.max(Math.floor(num), 0), MAX_YT_DAILY_CAP);
}

function getConfiguredCap(envKey, fallback, maxCap = 1000) {
  const raw = process.env[envKey];
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.floor(num), 0), maxCap);
}

function getUserHourlyCap(provider) {
  if (provider === 'YouTube') return getConfiguredCap('YOUTUBE_DISCOVERY_USER_CAP', DEFAULT_USER_HOURLY_CAPS.YouTube, 100);
  if (provider === 'Spotify') return getConfiguredCap('SPOTIFY_DISCOVERY_USER_CAP', DEFAULT_USER_HOURLY_CAPS.Spotify, 200);
  if (provider === 'SoundCloud') return getConfiguredCap('SOUNDCLOUD_DISCOVERY_USER_CAP', DEFAULT_USER_HOURLY_CAPS.SoundCloud, 200);
  return 20;
}

function getSeedHourlyCap(provider) {
  if (provider === 'YouTube') return getConfiguredCap('YOUTUBE_DISCOVERY_SEED_CAP', DEFAULT_SEED_HOURLY_CAPS.YouTube, 20);
  if (provider === 'Spotify') return getConfiguredCap('SPOTIFY_DISCOVERY_SEED_CAP', DEFAULT_SEED_HOURLY_CAPS.Spotify, 50);
  if (provider === 'SoundCloud') return getConfiguredCap('SOUNDCLOUD_DISCOVERY_SEED_CAP', DEFAULT_SEED_HOURLY_CAPS.SoundCloud, 50);
  return 6;
}

function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function pruneMapIfLarge(map, nowMs, maxSize = 512) {
  if (map.size < maxSize) return;
  for (const [k, v] of map.entries()) {
    if (!v || nowMs - v.windowStartMs >= BUDGET_WINDOW_MS) {
      map.delete(k);
    }
  }
  if (map.size >= maxSize) {
    let removed = 0;
    const target = Math.floor(maxSize * 0.25);
    for (const k of map.keys()) {
      map.delete(k);
      removed += 1;
      if (removed >= target) break;
    }
  }
}

function getWindowCount(map, key, nowMs) {
  const entry = map.get(key);
  if (!entry || nowMs - entry.windowStartMs >= BUDGET_WINDOW_MS) return 0;
  return entry.count;
}

function incrementWindowCount(map, key, nowMs) {
  pruneMapIfLarge(map, nowMs);
  const entry = map.get(key);
  if (!entry || nowMs - entry.windowStartMs >= BUDGET_WINDOW_MS) {
    map.set(key, { windowStartMs: nowMs, count: 1 });
  } else {
    entry.count += 1;
  }
}

function checkBudget(provider, { userId = null, seedScopeKey = '' }, nowMs) {
  if (provider === 'YouTube') {
    const today = utcDayKey(nowMs);
    const dailyCap = getYoutubeDailyCap();
    const usedToday = youtubeDailyUsage.dayKey === today ? youtubeDailyUsage.count : 0;
    if (usedToday >= dailyCap) {
      return { allowed: false, reason: 'YouTube daily discovery search budget reached.' };
    }
  } else {
    const hourlyCap = DEFAULT_PROVIDER_HOURLY_CAPS[provider] || 200;
    if (getWindowCount(providerHourlyUsage, provider, nowMs) >= hourlyCap) {
      return { allowed: false, reason: `${provider} hourly discovery budget reached.` };
    }
  }

  if (userId != null) {
    const userCap = getUserHourlyCap(provider);
    const uKey = `u:${userId}|${provider}`;
    if (getWindowCount(userProviderUsage, uKey, nowMs) >= userCap) {
      return { allowed: false, reason: `${provider} per-user discovery budget reached.` };
    }
  }

  if (seedScopeKey) {
    const seedCap = getSeedHourlyCap(provider);
    const sKey = `${provider}|${seedScopeKey}`;
    if (getWindowCount(seedProviderUsage, sKey, nowMs) >= seedCap) {
      return { allowed: false, reason: `${provider} per-seed discovery budget reached.` };
    }
  }

  return { allowed: true, reason: null };
}

function consumeBudget(provider, { userId = null, seedScopeKey = '' }, nowMs) {
  if (provider === 'YouTube') {
    const today = utcDayKey(nowMs);
    if (youtubeDailyUsage.dayKey !== today) {
      youtubeDailyUsage = { dayKey: today, count: 1 };
    } else {
      youtubeDailyUsage.count += 1;
    }
  } else {
    incrementWindowCount(providerHourlyUsage, provider, nowMs);
  }

  if (userId != null) {
    incrementWindowCount(userProviderUsage, `u:${userId}|${provider}`, nowMs);
  }
  if (seedScopeKey) {
    incrementWindowCount(seedProviderUsage, `${provider}|${seedScopeKey}`, nowMs);
  }
}

function sanitizeQueryToken(value) {
  return String(value || '')
    .replace(/["\\<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function normalizeLiveTrack(raw, fallbackProvider) {
  if (!raw || typeof raw !== 'object') return null;
  const provider = String(raw.provider || fallbackProvider || '').trim();
  const externalId = String(raw.external_id || '').trim();
  const title = String(raw.title || '').trim();
  if (!provider || !externalId || !title) return null;

  const artistsList = Array.isArray(raw.artists)
    ? raw.artists.map((a) => String(a || '').trim()).filter(Boolean)
    : (typeof raw.artists === 'string'
      ? raw.artists.split(',').map((a) => a.trim()).filter(Boolean)
      : []);
  const durationMs = Number.isFinite(Number(raw.duration_ms)) && Number(raw.duration_ms) > 0
    ? Number(raw.duration_ms)
    : (Number.isFinite(Number(raw.duration_seconds)) && Number(raw.duration_seconds) > 0
      ? Math.round(Number(raw.duration_seconds) * 1000)
      : 0);
  const artworkUrl = normalizeArtworkUrl(raw.artwork_url || raw.cover_art_url || null);

  return {
    _kind: 'live',
    master_track_id: null,
    provider,
    external_id: externalId,
    title,
    artists: artistsList,
    artist_list: artistsList,
    primary_artist_name: artistsList[0] || '',
    album_title: raw.album_title ? String(raw.album_title) : null,
    genre_id: null,
    genre_name: raw.genre_name ? String(raw.genre_name) : null,
    duration_seconds: Math.round(durationMs / 1000),
    duration_ms: durationMs,
    isrc: raw.isrc ? String(raw.isrc) : null,
    artwork_url: artworkUrl,
    cover_art_url: artworkUrl,
    canonical_url: raw.canonical_url || null,
    embed_url: raw.embed_url || null,
    total_plays: 0,
    available_sources: 1,
    available_platforms: [provider],
    playable: raw.playable !== false,
  };
}

function isValidDiscoveryCandidate(track, { seed = null, seedDesc = null } = {}) {
  if (!track || !track.provider || !track.external_id || !track.title) return false;
  if (track.playable === false) return false;

  if (JUNK_TITLE_RE.test(track.title)) return false;
  const artistText = Array.isArray(track.artist_list)
    ? track.artist_list.join(' ')
    : (Array.isArray(track.artists) ? track.artists.join(' ') : String(track.artists || ''));
  if (artistText && JUNK_ARTIST_RE.test(artistText)) return false;

  const durationMs = Number(track.duration_ms) || 0;
  if (durationMs > 0) {
    const seedDurationMs = Number(seed?.duration_ms) || 0;
    const minDuration = seedDurationMs > 0 && seedDurationMs < MIN_MUSIC_DURATION_MS
      ? Math.max(10_000, Math.floor(seedDurationMs * 0.5))
      : MIN_MUSIC_DURATION_MS;
    const maxDuration = seedDurationMs > 0 && seedDurationMs > MAX_MUSIC_DURATION_MS
      ? Math.min(3600_000, Math.ceil(seedDurationMs * 1.5))
      : MAX_MUSIC_DURATION_MS;
    if (durationMs < minDuration || durationMs > maxDuration) {
      return false;
    }
  }

  if (seedDesc) {
    const candDesc = normalizeTrackDescriptor(track);
    if (areTracksAliases(candDesc, seedDesc)) return false;
    // Reject exact same normalized title as seed track (catches unlabeled covers/re-uploads)
    if (seedDesc.normTitle && candDesc.normTitle && seedDesc.normTitle === candDesc.normTitle) {
      return false;
    }
    if (seedDesc.normTitle && candDesc.splitTitle?.rightNormTitle && seedDesc.normTitle === candDesc.splitTitle.rightNormTitle) {
      return false;
    }
  }

  return true;
}

function extractCleanArtistKeys(track) {
  const rawList = Array.isArray(track.artist_list) && track.artist_list.length > 0
    ? track.artist_list
    : splitArtistTokens(track.artists || track.primary_artist_name || '');
  const { featured } = stripFeatFromTitle(track.title || '');
  return [...new Set([...rawList, ...featured].map(cleanArtistName).filter(Boolean))];
}

function trackMatchesArtistKey(track, targetArtistKey) {
  if (!targetArtistKey) return false;
  const compactTarget = targetArtistKey.replace(/\s+/g, '');
  const keys = extractCleanArtistKeys(track);
  for (const key of keys) {
    if (key === targetArtistKey) return true;
    if (compactTarget.length >= 3 && key.replace(/\s+/g, '') === compactTarget) return true;
  }
  return false;
}

function isProviderConfigured(provider) {
  if (provider === 'Spotify') return Boolean(ADAPTERS.Spotify?.isConfigured?.());
  // SoundCloud discovery is strictly official API only (NEVER scrape)
  if (provider === 'SoundCloud') return Boolean(ADAPTERS.SoundCloud?.isConfigured?.());
  if (provider === 'YouTube') return Boolean(ADAPTERS.YouTube?.isSearchConfigured?.());
  return false;
}

function classifyDiscoveryError(err, provider) {
  const code = String(err?.code || '').toUpperCase();
  const statusCode = Number(err?.statusCode || err?.upstreamStatus || 0);
  const rawRetry = Number(err?.retryAfterSeconds);
  const hasRetry = Number.isFinite(rawRetry) && rawRetry > 0;

  if (code === 'NOT_CONFIGURED') {
    return {
      status: 'unconfigured',
      reason: `${provider} credentials are not configured.`,
      retry_after_seconds: null,
      cooldownSeconds: 0,
    };
  }

  if (code === 'QUOTA_EXCEEDED' || (statusCode === 403 && /quota|daily limit/i.test(String(err?.message || '')))) {
    const retryAfter = hasRetry ? Math.min(Math.max(Math.ceil(rawRetry), 60), 86_400) : 900;
    return {
      status: 'quota_exceeded',
      reason: `${provider} discovery quota exceeded.`,
      retry_after_seconds: retryAfter,
      cooldownSeconds: retryAfter,
    };
  }

  if (code === 'RATE_LIMITED' || statusCode === 429) {
    const retryAfter = hasRetry ? Math.min(Math.max(Math.ceil(rawRetry), 5), 3600) : 60;
    return {
      status: 'rate_limited',
      reason: `${provider} rate limit reached.`,
      retry_after_seconds: retryAfter,
      cooldownSeconds: retryAfter,
    };
  }

  if (code === 'UNSUPPORTED' || code === 'PROVIDER_NOT_ENABLED' || code === 'NOT_IMPLEMENTED') {
    return {
      status: 'unsupported',
      reason: `${provider} discovery endpoint is unsupported or not enabled.`,
      retry_after_seconds: null,
      cooldownSeconds: 300,
    };
  }

  if (
    code === 'ACCESS_DENIED'
    || code === 'ACCOUNT_NOT_ALLOWED'
    || code === 'TOKEN_EXPIRED'
    || code === 'OAUTH_ERROR'
    || code === 'MISSING_SCOPE'
    || statusCode === 401
    || statusCode === 403
  ) {
    return {
      status: 'auth_error',
      reason: `${provider} rejected discovery credentials or permissions.`,
      retry_after_seconds: null,
      cooldownSeconds: 300,
    };
  }

  if (code === 'TIMEOUT' || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return {
      status: 'timeout',
      reason: `${provider} discovery request timed out.`,
      retry_after_seconds: null,
      cooldownSeconds: 0,
    };
  }

  return {
    status: 'unavailable',
    reason: `${provider} discovery is temporarily unavailable.`,
    retry_after_seconds: null,
    cooldownSeconds: 0,
  };
}

function registerScopeCacheKey(provider, seedScopeKey, cacheKey) {
  if (!seedScopeKey) return;
  const idxKey = `${provider}|${seedScopeKey}`;
  let list = staleScopeIndex.get(idxKey);
  if (!list) {
    list = [];
    staleScopeIndex.set(idxKey, list);
  }
  const existingPos = list.indexOf(cacheKey);
  if (existingPos !== -1) list.splice(existingPos, 1);
  list.unshift(cacheKey);
  if (list.length > 12) list.length = 12;

  if (staleScopeIndex.size > 400) {
    const firstKey = staleScopeIndex.keys().next().value;
    if (firstKey !== undefined) staleScopeIndex.delete(firstKey);
  }
}

function getScopedStalePool(provider, seedScopeKey, nowMs) {
  if (!seedScopeKey) return [];
  const idxKey = `${provider}|${seedScopeKey}`;
  const keys = staleScopeIndex.get(idxKey);
  if (!keys || keys.length === 0) return [];

  const seen = new Set();
  const tracks = [];
  for (const cacheKey of keys) {
    const entry = rawPublicCache.get(cacheKey);
    if (!entry || nowMs >= entry.staleExpiresAt || !Array.isArray(entry.items)) continue;
    for (const item of entry.items) {
      const k = `${item.provider}:${item.external_id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      tracks.push(item);
    }
  }
  return tracks;
}

function getScopedCachedTracks({ seedScopeKeys = [] } = {}) {
  const nowMs = Date.now();
  const seen = new Set();
  const tracks = [];

  for (const scopeKey of seedScopeKeys) {
    if (!scopeKey) continue;
    for (const provider of DISCOVERY_PROVIDERS) {
      const keys = staleScopeIndex.get(`${provider}|${scopeKey}`);
      if (!keys) continue;
      for (const cacheKey of keys) {
        const entry = rawPublicCache.get(cacheKey);
        if (!entry || nowMs >= entry.expiresAt || !Array.isArray(entry.items)) continue;
        for (const item of entry.items) {
          const k = `${item.provider}:${item.external_id}`;
          if (seen.has(k)) continue;
          seen.add(k);
          tracks.push(item);
        }
      }
    }
  }

  return tracks;
}

function makeProviderReport({ status, reason = null, retry_after_seconds = null, fetched = 0, page = 0, _underlyingError = null }) {
  const report = {
    status,
    reason,
    retry_after_seconds: retry_after_seconds != null ? Number(retry_after_seconds) : null,
    fetched: Number(fetched) || 0,
    page: Number(page) || 0,
  };
  if (_underlyingError) {
    Object.defineProperty(report, '_underlyingError', {
      value: _underlyingError,
      enumerable: false,
      configurable: true,
    });
  }
  return report;
}

function makeAllProvidersReport(status, reason, page = 0) {
  return {
    Spotify: makeProviderReport({ status, reason, page }),
    SoundCloud: makeProviderReport({ status, reason, page }),
    YouTube: makeProviderReport({ status, reason, page }),
  };
}

function createDeadlineSignal(callerSignal, timeoutMs = DISCOVERY_TIMEOUT_MS) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

async function runWithTimeout(promise, timeoutMs, provider) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${provider} discovery timed out`);
          err.code = 'TIMEOUT';
          err.name = 'TimeoutError';
          reject(err);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function executePublicProviderQuery({
  provider,
  seedKind,
  seedScopeKey,
  query,
  page = 0,
  limit = 10,
  userId = null,
  allowLive = true,
  signal = null,
  fetcher,
}) {
  const safePage = Math.min(Math.max(Math.floor(Number(page) || 0), 0), MAX_PAGE);
  if (!isProviderConfigured(provider)) {
    return {
      items: [],
      hasMore: false,
      report: makeProviderReport({
        status: 'unconfigured',
        reason: `${provider} credentials are not configured.`,
        page: safePage,
      }),
    };
  }

  const normQuery = normalizeText(query) || String(query || '').trim().toLowerCase();
  if (!normQuery) {
    return {
      items: [],
      hasMore: false,
      report: makeProviderReport({
        status: 'skipped_not_needed',
        reason: 'No public discovery query available.',
        page: safePage,
      }),
    };
  }

  const cacheKey = `${provider}|${seedKind}|${seedScopeKey}|${normQuery}|p:${safePage}`;
  const nowMs = Date.now();

  // 1. Fresh raw public cache hit
  const cached = rawPublicCache.get(cacheKey);
  if (cached && nowMs < cached.expiresAt) {
    return {
      items: cached.items,
      hasMore: Boolean(cached.nextCursor) || (cached.items.length > 0 && safePage < MAX_PAGE),
      report: makeProviderReport({
        status: 'cached',
        reason: null,
        fetched: cached.items.length,
        page: safePage,
      }),
    };
  }

  if (!allowLive) {
    return {
      items: [],
      hasMore: false,
      report: makeProviderReport({
        status: 'skipped_not_needed',
        reason: 'Local and cached candidates satisfied request without live provider fanout.',
        page: safePage,
      }),
    };
  }

  // 2. Active provider cooldown check -> serve scoped stale public pool if available
  const cooldown = providerCooldowns.get(provider);
  if (cooldown && nowMs < cooldown.untilMs) {
    const retryAfter = Math.max(1, Math.ceil((cooldown.untilMs - nowMs) / 1000));
    const staleItems = getScopedStalePool(provider, seedScopeKey, nowMs);
    if (staleItems.length > 0) {
      return {
        items: staleItems,
        hasMore: false,
        report: makeProviderReport({
          status: 'stale_cache',
          reason: `${provider} is in cooldown (${cooldown.status}); serving cached public pool.`,
          retry_after_seconds: retryAfter,
          fetched: staleItems.length,
          page: safePage,
          _underlyingError: cooldown.status,
        }),
      };
    }
    return {
      items: [],
      hasMore: false,
      report: makeProviderReport({
        status: cooldown.status,
        reason: cooldown.reason,
        retry_after_seconds: retryAfter,
        fetched: 0,
        page: safePage,
      }),
    };
  }
  if (cooldown && nowMs >= cooldown.untilMs) {
    providerCooldowns.delete(provider);
  }

  // 3. Singleflight deduplication BEFORE consuming a second budget slot!
  const existingFlight = inFlightRequests.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  // 4. Budget check (YouTube daily cap, provider hourly cap, per-user cap, per-seed cap)
  const budget = checkBudget(provider, { userId, seedScopeKey }, nowMs);
  if (!budget.allowed) {
    const staleItems = getScopedStalePool(provider, seedScopeKey, nowMs);
    if (staleItems.length > 0) {
      return {
        items: staleItems,
        hasMore: false,
        report: makeProviderReport({
          status: 'stale_cache',
          reason: `${budget.reason} Serving cached public pool.`,
          fetched: staleItems.length,
          page: safePage,
        }),
      };
    }
    return {
      items: [],
      hasMore: false,
      report: makeProviderReport({
        status: 'skipped_budget',
        reason: budget.reason,
        fetched: 0,
        page: safePage,
      }),
    };
  }

  consumeBudget(provider, { userId, seedScopeKey }, nowMs);

  const flightPromise = (async () => {
    const deadlineSignal = createDeadlineSignal(signal, DISCOVERY_TIMEOUT_MS);
    try {
      const result = await runWithTimeout(
        fetcher({ query, page: safePage, limit, signal: deadlineSignal }),
        DISCOVERY_TIMEOUT_MS,
        provider
      );
      const rawItems = Array.isArray(result?.items) ? result.items : [];
      const normalized = rawItems
        .map((item) => normalizeLiveTrack(item, provider))
        .filter(Boolean);
      const nextCursor = result?.nextCursor || null;

      if (provider === 'YouTube' && nextCursor && safePage < MAX_PAGE) {
        youtubePageTokens.put(`${seedScopeKey}|${normQuery}|p:${safePage + 1}`, String(nextCursor));
      }

      const completedAt = Date.now();
      rawPublicCache.put(cacheKey, {
        items: normalized,
        nextCursor,
        fetchedAt: completedAt,
        expiresAt: completedAt + RAW_CACHE_TTL_MS,
        staleExpiresAt: completedAt + STALE_POOL_TTL_MS,
        seedScopeKey,
        provider,
        query: normQuery,
        page: safePage,
      });
      registerScopeCacheKey(provider, seedScopeKey, cacheKey);

      return {
        items: normalized,
        hasMore: Boolean(nextCursor) || (normalized.length > 0 && safePage < MAX_PAGE),
        report: makeProviderReport({
          status: 'ok',
          reason: null,
          fetched: normalized.length,
          page: safePage,
        }),
      };
    } catch (err) {
      const classified = classifyDiscoveryError(err, provider);
      const errNow = Date.now();
      if (classified.cooldownSeconds > 0) {
        providerCooldowns.set(provider, {
          status: classified.status,
          reason: classified.reason,
          untilMs: errNow + classified.cooldownSeconds * 1000,
          retryAfterSeconds: classified.retry_after_seconds,
        });
      }

      const staleItems = getScopedStalePool(provider, seedScopeKey, errNow);
      if (staleItems.length > 0) {
        return {
          items: staleItems,
          hasMore: false,
          report: makeProviderReport({
            status: 'stale_cache',
            reason: `${classified.reason} Serving cached public pool.`,
            retry_after_seconds: classified.retry_after_seconds,
            fetched: staleItems.length,
            page: safePage,
            _underlyingError: classified.status,
          }),
        };
      }

      return {
        items: [],
        hasMore: false,
        report: makeProviderReport({
          status: classified.status,
          reason: classified.reason,
          retry_after_seconds: classified.retry_after_seconds,
          fetched: 0,
          page: safePage,
        }),
      };
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  })();

  inFlightRequests.set(cacheKey, flightPromise);
  return flightPromise;
}

async function isPrivateSeed(seed) {
  if (!seed || typeof seed !== 'object') return false;
  if (seed.provider === 'Local_Upload') return true;
  if (seed.is_private_upload === true) return true;
  if (seed.local_upload_owner_id != null) return true;

  if (!seed._privateChecked && seed.master_track_id != null) {
    const mtId = Number(seed.master_track_id);
    if (Number.isInteger(mtId) && mtId > 0) {
      try {
        const rows = await db.query(
          `SELECT owner_id FROM Local_Uploads WHERE master_track_id = ? LIMIT 1`,
          [mtId]
        );
        if (Array.isArray(rows) && rows.length > 0) {
          return true;
        }
      } catch {
        // Fail closed when Local_Uploads ownership/status cannot be verified
        return true;
      }
    }
  }

  return false;
}

function hasVerifiedPublicTrackIdentity(seed) {
  if (!seed || typeof seed !== 'object') return false;
  if (seed.provider === 'Local_Upload' || seed.is_private_upload) return false;
  if (seed.provider && seed.external_id && ['Spotify', 'YouTube', 'SoundCloud'].includes(seed.provider)) {
    return true;
  }
  if (Array.isArray(seed.linked_sources) && seed.linked_sources.some((s) => s?.provider && s?.external_id && s.provider !== 'Local_Upload')) {
    return true;
  }
  if (seed.isrc) return true;
  if (seed.master_track_id != null) return true;
  if (seed.title && ((Array.isArray(seed.artists) && seed.artists.length > 0) || seed.artist_name)) {
    return true;
  }
  return false;
}

function collectCanonicalGenres(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!raw) continue;
    const norm = normalizeCanonicalGenre(String(raw));
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (key === 'unclassified' || seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

function collectDistinctArtists(list, excludeCleanKeys = new Set()) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const key = cleanArtistName(trimmed) || normalizeText(trimmed);
    if (!key || excludeCleanKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function makeProviderFetchers({ seedScopeKey }) {
  return {
    Spotify: async ({ query, page, limit, signal }) => {
      const offset = Math.min(page * 10, 50);
      return ADAPTERS.Spotify.searchTracksPage(query, Math.min(limit, 10), {
        offset,
        signal,
      });
    },
    SoundCloud: async ({ query, page, limit, signal }) => {
      const offset = Math.min(page * 10, 50);
      // STRICTLY official SoundCloud API only (NEVER scrape!)
      return ADAPTERS.SoundCloud.searchTracksPage(query, Math.min(limit, 10), {
        offset,
        officialOnly: true,
        signal,
      });
    },
    YouTube: async ({ query, page, limit, signal }) => {
      const normQuery = normalizeText(query) || String(query || '').trim().toLowerCase();
      const cursor = page > 0
        ? (youtubePageTokens.get(`${seedScopeKey}|${normQuery}|p:${page}`) || null)
        : null;
      return ADAPTERS.YouTube.searchTracksPage(query, Math.min(limit, 8), {
        ...(cursor ? { cursor } : {}),
        signal,
      });
    },
  };
}

function buildArtistDiscoveryQueries({ primaryArtist, genres, relatedArtists, page }) {
  const queries = {
    Spotify: { query: '', activeGenre: null, activeRelated: null, queryPage: page },
    SoundCloud: { query: '', activeGenre: null, activeRelated: null, queryPage: page },
    YouTube: { query: '', activeGenre: null, activeRelated: null, queryPage: page },
  };

  const hasGenres = genres.length > 0;
  const hasRelated = relatedArtists.length > 0;

  if (hasGenres && hasRelated) {
    // Alternate between genre-based similar artist searches and related-artist searches across pages
    if (page % 2 === 0) {
      const gIdx = Math.floor(page / 2) % genres.length;
      const g = genres[gIdx];
      const rel = relatedArtists[Math.floor(page / 2) % relatedArtists.length];
      const offsetPage = Math.floor(page / (2 * genres.length));
      queries.Spotify = { query: `genre:"${sanitizeQueryToken(g)}"`, activeGenre: g, activeRelated: null, queryPage: offsetPage };
      queries.SoundCloud = { query: sanitizeQueryToken(`${g} ${rel}`), activeGenre: g, activeRelated: rel, queryPage: offsetPage };
      queries.YouTube = {
        query: sanitizeQueryToken(`${g} ${YOUTUBE_QUERY_VARIANTS[offsetPage % YOUTUBE_QUERY_VARIANTS.length]}`),
        activeGenre: g,
        activeRelated: null,
        queryPage: offsetPage,
      };
    } else {
      const rIdx = Math.floor(page / 2) % relatedArtists.length;
      const rel = relatedArtists[rIdx];
      const g = genres[rIdx % genres.length];
      const offsetPage = Math.floor(page / (2 * relatedArtists.length));
      queries.Spotify = { query: `artist:"${sanitizeQueryToken(rel)}"`, activeGenre: g, activeRelated: rel, queryPage: offsetPage };
      queries.SoundCloud = { query: sanitizeQueryToken(rel), activeGenre: g, activeRelated: rel, queryPage: offsetPage };
      queries.YouTube = { query: sanitizeQueryToken(`${rel} official audio`), activeGenre: g, activeRelated: rel, queryPage: offsetPage };
    }
  } else if (hasGenres) {
    const g = genres[page % genres.length];
    const cycle = Math.floor(page / genres.length);
    queries.Spotify = { query: `genre:"${sanitizeQueryToken(g)}"`, activeGenre: g, activeRelated: null, queryPage: cycle };
    queries.SoundCloud = { query: sanitizeQueryToken(cycle > 0 ? `${g} music` : g), activeGenre: g, activeRelated: null, queryPage: cycle };
    queries.YouTube = {
      query: sanitizeQueryToken(`${g} ${YOUTUBE_QUERY_VARIANTS[cycle % YOUTUBE_QUERY_VARIANTS.length]}`),
      activeGenre: g,
      activeRelated: null,
      queryPage: cycle,
    };
  } else if (hasRelated) {
    const rel = relatedArtists[page % relatedArtists.length];
    const cycle = Math.floor(page / relatedArtists.length);
    queries.Spotify = { query: `artist:"${sanitizeQueryToken(rel)}"`, activeGenre: null, activeRelated: rel, queryPage: cycle };
    queries.SoundCloud = { query: sanitizeQueryToken(rel), activeGenre: null, activeRelated: rel, queryPage: cycle };
    queries.YouTube = { query: sanitizeQueryToken(`${rel} official audio`), activeGenre: null, activeRelated: rel, queryPage: cycle };
  } else {
    // No genre or related artist metadata yet: search public artist space safely;
    // post-classification strictly separates same_artist from similar_artist!
    const safeArtist = sanitizeQueryToken(primaryArtist);
    queries.Spotify = { query: safeArtist, activeGenre: null, activeRelated: null, queryPage: page };
    queries.SoundCloud = { query: safeArtist, activeGenre: null, activeRelated: null, queryPage: page };
    queries.YouTube = { query: `${safeArtist} music`, activeGenre: null, activeRelated: null, queryPage: page };
  }

  return queries;
}

async function discoverSimilarForArtist(seed, {
  page = 0,
  limit = 12,
  userId = null,
  catalogGenres = [],
  catalogRelatedArtists = [],
  allowLive = true,
  signal = null,
} = {}) {
  const safePage = Math.min(Math.max(Math.floor(Number(page) || 0), 0), MAX_PAGE);

  if (await isPrivateSeed(seed)) {
    return {
      items: [],
      hasMore: false,
      providers: makeAllProvidersReport(
        'skipped_private_seed',
        'Private upload seeds are never sent to external providers.',
        safePage
      ),
    };
  }

  const primaryArtist = String(seed?.artist_name || seed?.artists?.[0] || '').trim();
  const seedArtistKey = cleanArtistName(primaryArtist) || normalizeText(primaryArtist);
  if (!primaryArtist || !seedArtistKey) {
    return {
      items: [],
      hasMore: false,
      providers: makeAllProvidersReport('skipped_not_needed', 'No public artist seed provided.', safePage),
    };
  }

  const genres = collectCanonicalGenres([
    seed?.genre_name,
    ...(Array.isArray(seed?.genres) ? seed.genres : []),
    ...catalogGenres,
  ]);
  const seedArtistKeySet = new Set([seedArtistKey]);
  const relatedArtists = collectDistinctArtists([
    ...(Array.isArray(seed?.related_artists) ? seed.related_artists : []),
    ...(Array.isArray(seed?.collaborators) ? seed.collaborators : []),
    ...catalogRelatedArtists,
  ], seedArtistKeySet);

  const seedScopeKey = `artist:${seedArtistKey}`;
  const queryPlan = buildArtistDiscoveryQueries({ primaryArtist, genres, relatedArtists, page: safePage });
  const fetchers = makeProviderFetchers({ seedScopeKey });

  const outcomes = await Promise.all(
    DISCOVERY_PROVIDERS.map(async (provider) => {
      const plan = queryPlan[provider];
      const res = await executePublicProviderQuery({
        provider,
        seedKind: 'artist',
        seedScopeKey,
        query: plan.query,
        page: plan.queryPage,
        limit,
        userId,
        allowLive,
        signal,
        fetcher: fetchers[provider],
      });
      // Report requested page index for clarity
      res.report.page = safePage;
      return { provider, plan, res };
    })
  );

  const providers = {};
  const collected = [];
  const chosenDescs = [];
  let hasMore = false;

  for (const { provider, plan, res } of outcomes) {
    providers[provider] = res.report;
    if (res.hasMore) hasMore = true;

    for (const track of res.items) {
      if (!isValidDiscoveryCandidate(track)) continue;
      const desc = normalizeTrackDescriptor(track);
      if (isAliasedToAny(desc, chosenDescs)) continue;
      chosenDescs.push(desc);

      const isSameArtist = trackMatchesArtistKey(track, seedArtistKey);
      if (isSameArtist) {
        collected.push({
          track,
          score: 7.2,
          origin: 'external_artist_catalog',
          relation: 'same_artist',
          isFamiliarFallback: false,
          reasons: [{ kind: 'same_artist', label: `More from ${primaryArtist}` }],
          _aliasDesc: desc,
        });
      } else {
        const label = plan.activeRelated
          ? `Similar artist to ${primaryArtist}`
          : (plan.activeGenre
            ? `Similar ${plan.activeGenre} artist to ${primaryArtist}`
            : `Similar artist to ${primaryArtist}`);
        collected.push({
          track,
          score: 8.8,
          origin: 'external_similar',
          relation: 'similar_artist',
          isFamiliarFallback: false,
          reasons: [{ kind: 'similar_artist', label }],
          _aliasDesc: desc,
        });
      }
    }
  }

  return {
    items: collected,
    hasMore: hasMore && safePage < MAX_PAGE,
    providers,
  };
}

function buildTrackDiscoveryQueries({ primaryArtist, featuredArtists, genres, relatedArtists, page }) {
  const queries = {
    Spotify: { query: '', activeGenre: null, activeRelated: null, queryPage: page },
    SoundCloud: { query: '', activeGenre: null, activeRelated: null, queryPage: page },
    YouTube: { query: '', activeGenre: null, activeRelated: null, queryPage: page },
  };

  // Prefer expanded metadata clues (genre, featured artists, co-occurring/related artists)
  // rather than blindly echoing the exact seed track title (which returns copies/covers).
  const expansionArtists = [...new Set([...featuredArtists, ...relatedArtists])];
  const hasGenres = genres.length > 0;
  const hasExpansionArtists = expansionArtists.length > 0;

  if (hasGenres && hasExpansionArtists) {
    if (page % 2 === 0) {
      const g = genres[Math.floor(page / 2) % genres.length];
      const rel = expansionArtists[Math.floor(page / 2) % expansionArtists.length];
      const cycle = Math.floor(page / (2 * genres.length));
      queries.Spotify = { query: `genre:"${sanitizeQueryToken(g)}"`, activeGenre: g, activeRelated: null, queryPage: cycle };
      queries.SoundCloud = { query: sanitizeQueryToken(`${g} ${rel}`), activeGenre: g, activeRelated: rel, queryPage: cycle };
      queries.YouTube = {
        query: sanitizeQueryToken(`${rel} ${g} official audio`),
        activeGenre: g,
        activeRelated: rel,
        queryPage: cycle,
      };
    } else {
      const rel = expansionArtists[Math.floor(page / 2) % expansionArtists.length];
      const g = genres[Math.floor(page / 2) % genres.length];
      const cycle = Math.floor(page / (2 * expansionArtists.length));
      queries.Spotify = { query: `artist:"${sanitizeQueryToken(rel)}"`, activeGenre: g, activeRelated: rel, queryPage: cycle };
      queries.SoundCloud = { query: sanitizeQueryToken(rel), activeGenre: g, activeRelated: rel, queryPage: cycle };
      queries.YouTube = {
        query: sanitizeQueryToken(`${g} ${YOUTUBE_QUERY_VARIANTS[cycle % YOUTUBE_QUERY_VARIANTS.length]}`),
        activeGenre: g,
        activeRelated: null,
        queryPage: cycle,
      };
    }
  } else if (hasGenres) {
    const g = genres[page % genres.length];
    const cycle = Math.floor(page / genres.length);
    queries.Spotify = { query: `genre:"${sanitizeQueryToken(g)}"`, activeGenre: g, activeRelated: null, queryPage: cycle };
    queries.SoundCloud = { query: sanitizeQueryToken(cycle > 0 ? `${g} tracks` : g), activeGenre: g, activeRelated: null, queryPage: cycle };
    queries.YouTube = {
      query: sanitizeQueryToken(`${g} ${YOUTUBE_QUERY_VARIANTS[cycle % YOUTUBE_QUERY_VARIANTS.length]}`),
      activeGenre: g,
      activeRelated: null,
      queryPage: cycle,
    };
  } else if (hasExpansionArtists) {
    const rel = expansionArtists[page % expansionArtists.length];
    const cycle = Math.floor(page / expansionArtists.length);
    queries.Spotify = { query: `artist:"${sanitizeQueryToken(rel)}"`, activeGenre: null, activeRelated: rel, queryPage: cycle };
    queries.SoundCloud = { query: sanitizeQueryToken(rel), activeGenre: null, activeRelated: rel, queryPage: cycle };
    queries.YouTube = { query: sanitizeQueryToken(`${rel} official audio`), activeGenre: null, activeRelated: rel, queryPage: cycle };
  } else if (primaryArtist) {
    // Expand by primary artist rather than repeating the exact seed song title
    const safeArtist = sanitizeQueryToken(primaryArtist);
    queries.Spotify = { query: `artist:"${safeArtist}"`, activeGenre: null, activeRelated: null, queryPage: page };
    queries.SoundCloud = { query: safeArtist, activeGenre: null, activeRelated: null, queryPage: page };
    queries.YouTube = { query: `${safeArtist} official audio`, activeGenre: null, activeRelated: null, queryPage: page };
  }

  return queries;
}

async function discoverSimilarForTrack(seed, {
  page = 0,
  limit = 12,
  userId = null,
  catalogGenres = [],
  catalogRelatedArtists = [],
  allowLive = true,
  signal = null,
} = {}) {
  const safePage = Math.min(Math.max(Math.floor(Number(page) || 0), 0), MAX_PAGE);

  if (await isPrivateSeed(seed) || !hasVerifiedPublicTrackIdentity(seed)) {
    const reason = await isPrivateSeed(seed)
      ? 'Private upload seeds are never sent to external providers.'
      : 'Track seed lacks a verified public identity.';
    return {
      items: [],
      hasMore: false,
      providers: makeAllProvidersReport('skipped_private_seed', reason, safePage),
    };
  }

  const seedDesc = normalizeTrackDescriptor(seed);
  const { featured: titleFeatured } = stripFeatFromTitle(seed?.title || '');
  const seedArtists = splitArtistTokens([
    ...(Array.isArray(seed?.artists) ? seed.artists : []),
    ...(seed?.artist_name ? [seed.artist_name] : []),
    ...titleFeatured,
  ]);
  const primaryArtist = seedArtists[0] || '';
  const primaryArtistKey = cleanArtistName(primaryArtist) || normalizeText(primaryArtist);
  const primaryKeySet = new Set(primaryArtistKey ? [primaryArtistKey] : []);
  const featuredArtists = collectDistinctArtists(seedArtists.slice(1), primaryKeySet);
  const relatedArtists = collectDistinctArtists([
    ...(Array.isArray(seed?.related_artists) ? seed.related_artists : []),
    ...(Array.isArray(seed?.co_occurring_artists) ? seed.co_occurring_artists : []),
    ...catalogRelatedArtists,
  ], primaryKeySet);

  const genres = collectCanonicalGenres([
    seed?.genre_name,
    ...(Array.isArray(seed?.genres) ? seed.genres : []),
    ...catalogGenres,
  ]);

  if (!primaryArtist && genres.length === 0 && relatedArtists.length === 0) {
    return {
      items: [],
      hasMore: false,
      providers: makeAllProvidersReport('skipped_not_needed', 'Insufficient verified public metadata for track similarity.', safePage),
    };
  }

  const seedIdentityPart = seed.master_track_id != null
    ? `mt:${seed.master_track_id}`
    : (seed.provider && seed.external_id
      ? `${seed.provider}:${seed.external_id}`
      : (seed.isrc ? `isrc:${seed.isrc}` : `${primaryArtistKey}:${seedDesc.normTitle}`));
  const seedScopeKey = `track:${seedIdentityPart}`;

  const queryPlan = buildTrackDiscoveryQueries({
    primaryArtist,
    featuredArtists,
    genres,
    relatedArtists,
    page: safePage,
  });
  const fetchers = makeProviderFetchers({ seedScopeKey });

  const outcomes = await Promise.all(
    DISCOVERY_PROVIDERS.map(async (provider) => {
      const plan = queryPlan[provider];
      const res = await executePublicProviderQuery({
        provider,
        seedKind: 'track',
        seedScopeKey,
        query: plan.query,
        page: plan.queryPage,
        limit,
        userId,
        allowLive,
        signal,
        fetcher: fetchers[provider],
      });
      res.report.page = safePage;
      return { provider, plan, res };
    })
  );

  const providers = {};
  const collected = [];
  const chosenDescs = [];
  let hasMore = false;

  for (const { provider, plan, res } of outcomes) {
    providers[provider] = res.report;
    if (res.hasMore) hasMore = true;

    for (const track of res.items) {
      if (!isValidDiscoveryCandidate(track, { seed, seedDesc })) continue;
      const desc = normalizeTrackDescriptor(track);
      if (isAliasedToAny(desc, chosenDescs)) continue;
      chosenDescs.push(desc);

      const isSamePrimaryArtist = primaryArtistKey && trackMatchesArtistKey(track, primaryArtistKey);
      if (isSamePrimaryArtist) {
        collected.push({
          track,
          score: 7.4,
          origin: 'external_artist_catalog',
          relation: 'same_artist',
          isFamiliarFallback: false,
          reasons: [{ kind: 'same_artist', label: `More from ${primaryArtist}` }],
          _aliasDesc: desc,
        });
      } else {
        const label = plan.activeRelated
          ? `Connected via ${plan.activeRelated}`
          : (plan.activeGenre
            ? `Similar ${plan.activeGenre} track`
            : `Similar track to ${seed.title || primaryArtist}`);
        collected.push({
          track,
          score: 8.6,
          origin: 'external_similar',
          relation: 'similar_track',
          isFamiliarFallback: false,
          reasons: [{ kind: 'similar_track', label }],
          _aliasDesc: desc,
        });
      }
    }
  }

  return {
    items: collected,
    hasMore: hasMore && safePage < MAX_PAGE,
    providers,
  };
}

async function discoverForHomeRefresh({
  topGenres = [],
  topPublicArtists = [],
  page = 0,
  limit = 12,
  userId = null,
  allowLive = true,
  signal = null,
} = {}) {
  const safePage = Math.min(Math.max(Math.floor(Number(page) || 0), 0), MAX_PAGE);
  const genres = collectCanonicalGenres(topGenres);
  const effectiveGenres = genres.length > 0 ? genres : COLD_START_DISCOVERY_GENRES;
  const publicArtistNames = collectDistinctArtists(
    topPublicArtists.map((a) => (typeof a === 'string' ? a : a?.name)).filter(Boolean)
  );
  const knownArtistKeySet = new Set(publicArtistNames.map((a) => cleanArtistName(a) || normalizeText(a)).filter(Boolean));

  const activeGenre = effectiveGenres[safePage % effectiveGenres.length];
  const cycle = Math.floor(safePage / effectiveGenres.length);
  const seedScopeKey = `home:${normalizeText(activeGenre) || 'discover'}`;
  const fetchers = makeProviderFetchers({ seedScopeKey });

  // Bounded 1 search/page per selected provider
  const spQuery = `genre:"${sanitizeQueryToken(activeGenre)}"`;
  const scQuery = sanitizeQueryToken(
    publicArtistNames.length > 0 && safePage % 2 === 1
      ? `${activeGenre} ${publicArtistNames[safePage % publicArtistNames.length]}`
      : activeGenre
  );
  const ytQuery = sanitizeQueryToken(
    `${activeGenre} ${YOUTUBE_QUERY_VARIANTS[cycle % YOUTUBE_QUERY_VARIANTS.length]}`
  );

  const planByProvider = {
    Spotify: { query: spQuery, queryPage: cycle },
    SoundCloud: { query: scQuery, queryPage: cycle },
    YouTube: { query: ytQuery, queryPage: cycle },
  };

  const outcomes = await Promise.all(
    DISCOVERY_PROVIDERS.map(async (provider) => {
      const plan = planByProvider[provider];
      const res = await executePublicProviderQuery({
        provider,
        seedKind: 'home',
        seedScopeKey,
        query: plan.query,
        page: plan.queryPage,
        limit,
        userId,
        allowLive,
        signal,
        fetcher: fetchers[provider],
      });
      res.report.page = safePage;
      return { provider, res };
    })
  );

  const providers = {};
  const novelItems = [];
  const artistPickItems = [];
  const seenDescs = [];
  let hasMore = false;

  for (const { provider, res } of outcomes) {
    providers[provider] = res.report;
    if (res.hasMore) hasMore = true;

    for (const track of res.items) {
      if (!isValidDiscoveryCandidate(track)) continue;
      const desc = normalizeTrackDescriptor(track);
      if (isAliasedToAny(desc, seenDescs)) continue;
      seenDescs.push(desc);

      const trackArtistKeys = extractCleanArtistKeys(track);
      const matchesKnownArtist = trackArtistKeys.some((k) => knownArtistKeySet.has(k));

      if (matchesKnownArtist) {
        const matchedName = track.primary_artist_name || track.artist_list?.[0] || 'your favorite artists';
        artistPickItems.push({
          track,
          score: 8.5,
          origin: 'external_artist_catalog',
          relation: 'same_artist',
          isFamiliarFallback: false,
          reasons: [{ kind: 'same_artist', label: `More from ${matchedName}` }],
          _aliasDesc: desc,
        });
      } else {
        novelItems.push({
          track,
          score: provider === 'Spotify' ? 7.8 : (provider === 'SoundCloud' ? 7.2 : 6.9),
          origin: 'external_similar',
          relation: 'genre_match',
          isFamiliarFallback: false,
          reasons: [{ kind: 'genre_affinity', label: `New ${activeGenre} discovery on ${provider}` }],
          _aliasDesc: desc,
        });
      }
    }
  }

  return {
    novelItems,
    artistPickItems,
    hasMore: hasMore && safePage < MAX_PAGE,
    providers,
  };
}

function buildRefreshMetadata({
  requested = false,
  newCount = 0,
  totalReturned = 0,
  rotation = 0,
  page = 0,
  hasMore = false,
  fallbackUsed = false,
  providers = null,
}) {
  const safePage = Math.min(Math.max(Math.floor(Number(page) || 0), 0), MAX_PAGE);
  const normalizedProviders = {};
  const failedProviders = [];
  let maxRetryAfter = null;
  let allPrivateSkipped = true;

  for (const name of DISCOVERY_PROVIDERS) {
    const raw = providers?.[name];
    const entry = raw
      ? {
          status: raw.status || 'skipped_not_needed',
          reason: raw.reason ?? null,
          retry_after_seconds: raw.retry_after_seconds != null ? Number(raw.retry_after_seconds) : null,
          fetched: Number(raw.fetched) || 0,
          page: Number(raw.page ?? safePage) || 0,
        }
      : {
          status: isProviderConfigured(name) ? 'skipped_not_needed' : 'unconfigured',
          reason: isProviderConfigured(name) ? null : `${name} credentials are not configured.`,
          retry_after_seconds: null,
          fetched: 0,
          page: safePage,
        };
    normalizedProviders[name] = entry;

    if (entry.status !== 'skipped_private_seed') {
      allPrivateSkipped = false;
    }

    const underlyingErr = raw?._underlyingError || null;
    const isFailed = ERROR_PROVIDER_STATUSES.has(entry.status) || (underlyingErr && ERROR_PROVIDER_STATUSES.has(underlyingErr));
    if (isFailed) {
      failedProviders.push({
        provider: name,
        status: ERROR_PROVIDER_STATUSES.has(entry.status) ? entry.status : underlyingErr,
        reason: entry.reason,
        retry_after_seconds: entry.retry_after_seconds,
      });
    }

    if (entry.retry_after_seconds != null && Number.isFinite(entry.retry_after_seconds) && entry.retry_after_seconds > 0) {
      maxRetryAfter = maxRetryAfter == null
        ? entry.retry_after_seconds
        : Math.max(maxRetryAfter, entry.retry_after_seconds);
    }
  }

  let status;
  let reason = null;
  let partial = false;
  let nextPage = null;

  if (newCount > 0) {
    status = 'updated';
    partial = failedProviders.length > 0;
    if (partial) {
      const names = failedProviders.map((f) => f.provider).join(', ');
      reason = `Some providers could not be reached (${names}); showing available results.`;
    }
    nextPage = (hasMore && safePage < MAX_PAGE) ? safePage + 1 : null;
  } else if (failedProviders.length > 0) {
    // CRITICAL TRUTH RULE: actual provider failures must NEVER be disguised as 'exhausted'!
    status = 'error';
    partial = false;
    const summary = failedProviders.map((f) => `${f.provider}: ${f.status}`).join('; ');
    reason = `Discovery providers failed (${summary}).`;
    nextPage = null;
  } else {
    status = 'exhausted';
    partial = false;
    reason = allPrivateSkipped
      ? 'Private upload seeds cannot be sent to external discovery providers.'
      : 'No additional unseen recommendations are available right now.';
    nextPage = null;
  }

  return {
    requested: Boolean(requested),
    status,
    reason,
    new_count: Math.max(0, Number(newCount) || 0),
    total_returned: Math.max(0, Number(totalReturned) || 0),
    rotation: Math.max(0, Number(rotation) || 0),
    page: safePage,
    next_page: nextPage,
    partial,
    fallback_used: Boolean(fallbackUsed),
    fallback_label: fallbackUsed ? 'Showing familiar picks from your listening' : null,
    retry_after_seconds: maxRetryAfter,
    providers: normalizedProviders,
  };
}

module.exports = {
  DISCOVERY_PROVIDERS,
  RAW_CACHE_TTL_MS,
  STALE_POOL_TTL_MS,
  DISCOVERY_TIMEOUT_MS,
  ERROR_PROVIDER_STATUSES,
  resetSimilarityDiscoveryState,
  getYoutubeDailyCap,
  isValidDiscoveryCandidate,
  isPrivateSeed,
  getScopedCachedTracks,
  discoverSimilarForArtist,
  discoverSimilarForTrack,
  discoverForHomeRefresh,
  buildRefreshMetadata,
  makeAllProvidersReport,
};
