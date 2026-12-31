const crypto = require('crypto');
const { LRUCache } = require('../../dsa');
const {
  normalizeText,
  tokenOverlapRatio,
  hasVersionMismatch,
  cleanArtistName,
} = require('./trackMatcher');

const POSITIVE_CACHE_TTL_MS = 15 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 2 * 60 * 1000;
const LRCLIB_TIMEOUT_MS = 5_000;
const GENIUS_API_TIMEOUT_MS = 5_000;
const GENIUS_LYRICS_DEADLINE_MS = 6_000;
const MAX_GENIUS_SCRAPE_CONCURRENCY = 2;
const DEFAULT_RETRY_AFTER_MS = 60_000;
const AUTH_ERROR_COOLDOWN_MS = 5 * 60 * 1000;
const DURATION_TOLERANCE_MS = 10_000;

const LRC_TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRC_OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
const LRC_META_TAG_RE = /^\[(?:ar|ti|al|au|by|length|re|ve|id|offset):.*\]$/i;

const lyricsCache = new LRUCache(200);
const inFlightLyrics = new Map();
const cooldownUntil = {
  lrclib: 0,
  genius_scrape: 0,
  genius_api: 0,
};

let activeGeniusScrapes = 0;
const geniusWaitQueue = [];

function resetLyricsServiceState() {
  lyricsCache.clear();
  inFlightLyrics.clear();
  cooldownUntil.lrclib = 0;
  cooldownUntil.genius_scrape = 0;
  cooldownUntil.genius_api = 0;
}

function isTrustedGeniusUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:'
      && (parsed.hostname === 'genius.com' || parsed.hostname === 'www.genius.com')
      && !parsed.username
      && !parsed.password
      && parsed.pathname.length > 1
    );
  } catch {
    return false;
  }
}

function parseRetryAfterMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.max(Math.ceil(seconds) * 1000, 5_000), 10 * 60 * 1000);
  }
  const dateMs = Date.parse(raw);
  if (!Number.isNaN(dateMs)) {
    return Math.min(Math.max(dateMs - Date.now(), 5_000), 10 * 60 * 1000);
  }
  return DEFAULT_RETRY_AFTER_MS;
}

function getUserAgent() {
  return 'OmniStream/1.0 (https://omni-stream.live)';
}

function parseSyncedLyrics(lrcText) {
  if (typeof lrcText !== 'string' || !lrcText.trim()) return null;

  const rawLines = lrcText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let offsetMs = 0;
  const parsedLines = [];
  let sawBracketTimestamp = false;
  let sawInvalidTimestamp = false;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const offsetMatch = trimmed.match(LRC_OFFSET_RE);
    if (offsetMatch) {
      const parsedOffset = Number(offsetMatch[1]);
      if (Number.isFinite(parsedOffset) && Math.abs(parsedOffset) <= 60_000) {
        offsetMs = parsedOffset;
      }
      continue;
    }

    if (LRC_META_TAG_RE.test(trimmed)) {
      continue;
    }

    LRC_TIMESTAMP_RE.lastIndex = 0;
    const timestamps = [];
    let match;
    while ((match = LRC_TIMESTAMP_RE.exec(trimmed)) !== null) {
      sawBracketTimestamp = true;
      const mins = Number(match[1]);
      const secs = Number(match[2]);
      if (!Number.isInteger(mins) || !Number.isInteger(secs) || secs >= 60) {
        sawInvalidTimestamp = true;
        continue;
      }
      let fracMs = 0;
      if (match[3] !== undefined) {
        const frac = match[3];
        if (frac.length === 1) fracMs = Number(frac) * 100;
        else if (frac.length === 2) fracMs = Number(frac) * 10;
        else fracMs = Number(frac.slice(0, 3));
      }
      const totalMs = Math.max(0, (mins * 60 + secs) * 1000 + fracMs - offsetMs);
      timestamps.push(totalMs);
    }

    if (timestamps.length === 0) continue;
    const text = trimmed.replace(LRC_TIMESTAMP_RE, '').trim();
    for (const timeMs of timestamps) {
      parsedLines.push({ time_ms: timeMs, text });
    }
  }

  if (!sawBracketTimestamp || parsedLines.length === 0) {
    return null;
  }
  if (sawInvalidTimestamp && parsedLines.length === 0) {
    return null;
  }

  parsedLines.sort((a, b) => a.time_ms - b.time_ms);
  return parsedLines;
}

function stripLrcTagsToPlain(lrcText) {
  if (typeof lrcText !== 'string') return '';
  return lrcText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((line) => !LRC_META_TAG_RE.test(line.trim()))
    .map((line) => line.replace(LRC_TIMESTAMP_RE, '').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isStrictLyricsMatch(target, candidate) {
  if (!target?.title || !candidate?.title) return false;
  if (hasVersionMismatch(target, candidate)) return false;

  const targetTitle = normalizeText(target.title);
  const candTitle = normalizeText(candidate.title);
  if (!targetTitle || !candTitle) return false;
  const titleSim = targetTitle === candTitle ? 1 : tokenOverlapRatio(targetTitle, candTitle);
  if (titleSim < 0.85) return false;

  const targetArtistStr = (Array.isArray(target.artists) ? target.artists : [target.artists])
    .map(cleanArtistName)
    .filter(Boolean)
    .join(' ');
  const candArtistStr = (Array.isArray(candidate.artists) ? candidate.artists : [candidate.artists])
    .map(cleanArtistName)
    .filter(Boolean)
    .join(' ');

  if (targetArtistStr) {
    if (!candArtistStr) return false;
    const targetCompact = targetArtistStr.replace(/\s+/g, '');
    const candCompact = candArtistStr.replace(/\s+/g, '');
    const artistOverlap = targetCompact === candCompact
      ? 1
      : tokenOverlapRatio(targetArtistStr, candArtistStr);
    if (artistOverlap < 0.6) return false;
  }

  const targetMs = Number(target.durationMs) || 0;
  const candMs = Number(candidate.durationMs) || 0;
  if (targetMs > 0 && candMs > 0 && Math.abs(targetMs - candMs) > DURATION_TOLERANCE_MS) {
    return false;
  }

  return true;
}

function buildLrclibResult(record) {
  const source = { provider: 'LRCLIB', url: 'https://lrclib.net/' };
  if (record.instrumental === true) {
    return { status: 'instrumental', source };
  }
  if (typeof record.syncedLyrics === 'string' && record.syncedLyrics.trim()) {
    const lines = parseSyncedLyrics(record.syncedLyrics);
    if (lines && lines.length > 0) {
      return { status: 'synced', source, lines };
    }
    const fallbackPlain = typeof record.plainLyrics === 'string' && record.plainLyrics.trim()
      ? record.plainLyrics.trim()
      : stripLrcTagsToPlain(record.syncedLyrics);
    if (fallbackPlain) {
      return { status: 'plain', source, text: fallbackPlain };
    }
  }
  if (typeof record.plainLyrics === 'string' && record.plainLyrics.trim()) {
    return { status: 'plain', source, text: record.plainLyrics.trim() };
  }
  return null;
}

function buildLrclibHeaders() {
  const headers = {
    Accept: 'application/json',
    'User-Agent': getUserAgent(),
  };
  const appId = String(process.env.LRCLIB_APP_ID || '').trim();
  if (appId) {
    headers['Lrclib-App-Id'] = appId;
  }
  const apiKey = String(process.env.LRCLIB_API_KEY || '').trim();
  if (apiKey) {
    headers['Lrclib-Api-Key'] = apiKey;
  }
  return headers;
}

async function fetchFromLrclib({ title, artists, albumTitle, durationMs }) {
  if (Date.now() < cooldownUntil.lrclib) {
    return { result: null, outcome: 'rate_limited' };
  }

  const primaryArtist = artists[0] || '';
  if (!title || !primaryArtist) {
    return { result: null, outcome: 'not_found' };
  }

  const headers = buildLrclibHeaders();
  const getParams = new URLSearchParams({
    track_name: title,
    artist_name: primaryArtist,
  });
  if (albumTitle) getParams.set('album_name', albumTitle);
  if (durationMs > 0) getParams.set('duration', String(Math.round(durationMs / 1000)));

  let getStatus = 0;
  try {
    const res = await fetch(`https://lrclib.net/api/get?${getParams.toString()}`, {
      headers,
      signal: AbortSignal.timeout(LRCLIB_TIMEOUT_MS),
    });
    getStatus = res.status;
    if (res.status === 429) {
      cooldownUntil.lrclib = Date.now() + parseRetryAfterMs(res.headers);
      return { result: null, outcome: 'rate_limited' };
    }
    if (res.status === 401 || res.status === 403) {
      cooldownUntil.lrclib = Date.now() + AUTH_ERROR_COOLDOWN_MS;
      return { result: null, outcome: 'provider_unavailable' };
    }
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data === 'object') {
        const matched = isStrictLyricsMatch(
          { title, artists, durationMs },
          {
            title: data.trackName || data.name || title,
            artists: data.artistName ? [data.artistName] : [primaryArtist],
            durationMs: Number(data.duration) > 0 ? Number(data.duration) * 1000 : 0,
          }
        );
        if (matched) {
          const built = buildLrclibResult(data);
          if (built) return { result: built, outcome: 'ok' };
        }
      }
    } else if (res.status >= 500) {
      return { result: null, outcome: 'provider_unavailable' };
    }
  } catch {
    return { result: null, outcome: 'provider_unavailable' };
  }

  // Bounded fallback to /api/search only on 404 or non-matching /api/get
  if (getStatus !== 404 && getStatus !== 200) {
    return { result: null, outcome: 'provider_unavailable' };
  }

  const searchParams = new URLSearchParams({
    track_name: title,
    artist_name: primaryArtist,
  });

  try {
    const res = await fetch(`https://lrclib.net/api/search?${searchParams.toString()}`, {
      headers,
      signal: AbortSignal.timeout(LRCLIB_TIMEOUT_MS),
    });
    if (res.status === 429) {
      cooldownUntil.lrclib = Date.now() + parseRetryAfterMs(res.headers);
      return { result: null, outcome: 'rate_limited' };
    }
    if (res.status === 401 || res.status === 403) {
      cooldownUntil.lrclib = Date.now() + AUTH_ERROR_COOLDOWN_MS;
      return { result: null, outcome: 'provider_unavailable' };
    }
    if (!res.ok) {
      return { result: null, outcome: res.status === 404 ? 'not_found' : 'provider_unavailable' };
    }
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) {
      return { result: null, outcome: 'not_found' };
    }

    const candidates = list
      .slice(0, 10)
      .filter((item) => item && typeof item === 'object')
      .filter((item) =>
        isStrictLyricsMatch(
          { title, artists, durationMs },
          {
            title: item.trackName || item.name || '',
            artists: item.artistName ? [item.artistName] : [],
            durationMs: Number(item.duration) > 0 ? Number(item.duration) * 1000 : 0,
          }
        )
      );

    candidates.sort((a, b) => {
      const aSynced = typeof a.syncedLyrics === 'string' && a.syncedLyrics.trim() ? 1 : 0;
      const bSynced = typeof b.syncedLyrics === 'string' && b.syncedLyrics.trim() ? 1 : 0;
      if (bSynced !== aSynced) return bSynced - aSynced;
      const aDiff = durationMs > 0 && Number(a.duration) > 0
        ? Math.abs(durationMs - Number(a.duration) * 1000)
        : Infinity;
      const bDiff = durationMs > 0 && Number(b.duration) > 0
        ? Math.abs(durationMs - Number(b.duration) * 1000)
        : Infinity;
      return aDiff - bDiff;
    });

    for (const candidate of candidates) {
      const built = buildLrclibResult(candidate);
      if (built) return { result: built, outcome: 'ok' };
    }
    return { result: null, outcome: 'not_found' };
  } catch {
    return { result: null, outcome: 'provider_unavailable' };
  }
}

function acquireGeniusScrapeSlot() {
  if (activeGeniusScrapes < MAX_GENIUS_SCRAPE_CONCURRENCY) {
    activeGeniusScrapes += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    geniusWaitQueue.push(resolve);
  });
}

function releaseGeniusScrapeSlot() {
  if (geniusWaitQueue.length > 0) {
    const next = geniusWaitQueue.shift();
    next();
  } else {
    activeGeniusScrapes = Math.max(0, activeGeniusScrapes - 1);
  }
}

function withDeadline(promise, timeoutMs) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('timeout');
      err.code = 'DEADLINE_EXCEEDED';
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function fetchFromGeniusLyricsPackage({ title, artists, durationMs }) {
  const enabled = String(process.env.GENIUS_LYRICS_ENABLED || '').trim().toLowerCase() === 'true';
  const token = String(process.env.GENIUS_CLIENT_ACCESS_TOKEN || '').trim();
  if (!enabled || !token) {
    return { result: null, outcome: 'unconfigured' };
  }
  if (Date.now() < cooldownUntil.genius_scrape) {
    return { result: null, outcome: 'rate_limited' };
  }

  const primaryArtist = artists[0] || '';
  if (!title || !primaryArtist) {
    return { result: null, outcome: 'not_found' };
  }

  let GeniusClient;
  try {
    ({ Client: GeniusClient } = require('genius-lyrics'));
  } catch {
    return { result: null, outcome: 'provider_unavailable' };
  }

  await acquireGeniusScrapeSlot();
  try {
    return await withDeadline(
      (async () => {
        const client = new GeniusClient(token);
        const query = `${title} ${primaryArtist}`.trim();
        const songs = await client.songs.search(query);
        if (!Array.isArray(songs) || songs.length === 0) {
          return { result: null, outcome: 'not_found' };
        }

        const matchedSong = songs.find((song) => {
          if (!song || !isTrustedGeniusUrl(song.url)) return false;
          const songArtist = song.artist?.name || song._raw?.primary_artist?.name || '';
          return isStrictLyricsMatch(
            { title, artists, durationMs },
            { title: song.title || '', artists: songArtist ? [songArtist] : [], durationMs: 0 }
          );
        });

        if (!matchedSong) {
          return { result: null, outcome: 'not_found' };
        }

        const validatedUrl = String(matchedSong.url).trim();
        if (!isTrustedGeniusUrl(validatedUrl)) {
          return { result: null, outcome: 'not_found' };
        }

        const text = await matchedSong.lyrics(false);
        const cleaned = typeof text === 'string' ? text.trim() : '';
        if (!cleaned) {
          return { result: null, outcome: 'not_found' };
        }

        return {
          result: {
            status: 'plain',
            source: { provider: 'Genius', url: validatedUrl },
            text: cleaned,
          },
          outcome: 'ok',
        };
      })(),
      GENIUS_LYRICS_DEADLINE_MS
    );
  } catch (err) {
    const statusCode = err?.error?.statusCode ?? err?.statusCode ?? null;
    if (statusCode === 429) {
      cooldownUntil.genius_scrape = Date.now() + DEFAULT_RETRY_AFTER_MS;
      return { result: null, outcome: 'rate_limited' };
    }
    if (err?.name === 'InvalidGeniusKeyError' || statusCode === 401 || statusCode === 403) {
      cooldownUntil.genius_scrape = Date.now() + AUTH_ERROR_COOLDOWN_MS;
      return { result: null, outcome: 'provider_unavailable' };
    }
    if (err?.name === 'NoResultError') {
      return { result: null, outcome: 'not_found' };
    }
    return { result: null, outcome: 'provider_unavailable' };
  } finally {
    releaseGeniusScrapeSlot();
  }
}

async function fetchFromGeniusApiLinkOnly({ title, artists, durationMs }) {
  const token = String(process.env.GENIUS_CLIENT_ACCESS_TOKEN || '').trim();
  if (!token) {
    return { result: null, outcome: 'unconfigured' };
  }
  if (Date.now() < cooldownUntil.genius_api) {
    return { result: null, outcome: 'rate_limited' };
  }

  const primaryArtist = artists[0] || '';
  if (!title || !primaryArtist) {
    return { result: null, outcome: 'not_found' };
  }

  const query = `${title} ${primaryArtist}`.trim();
  try {
    const res = await fetch(`https://api.genius.com/search?q=${encodeURIComponent(query)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': getUserAgent(),
      },
      signal: AbortSignal.timeout(GENIUS_API_TIMEOUT_MS),
    });

    if (res.status === 429) {
      cooldownUntil.genius_api = Date.now() + parseRetryAfterMs(res.headers);
      return { result: null, outcome: 'rate_limited' };
    }
    if (res.status === 401 || res.status === 403) {
      cooldownUntil.genius_api = Date.now() + AUTH_ERROR_COOLDOWN_MS;
      return { result: null, outcome: 'provider_unavailable' };
    }
    if (!res.ok) {
      return { result: null, outcome: 'provider_unavailable' };
    }

    const data = await res.json();
    const hits = Array.isArray(data?.response?.hits) ? data.response.hits : [];
    for (const hit of hits) {
      if (hit?.type !== 'song' || !hit.result) continue;
      const candidateUrl = String(hit.result.url || '').trim();
      if (!isTrustedGeniusUrl(candidateUrl)) continue;
      const candArtist = hit.result.primary_artist?.name || '';
      const matched = isStrictLyricsMatch(
        { title, artists, durationMs },
        { title: hit.result.title || '', artists: candArtist ? [candArtist] : [], durationMs: 0 }
      );
      if (matched) {
        return {
          result: {
            status: 'link_only',
            source: { provider: 'Genius', url: candidateUrl },
          },
          outcome: 'ok',
        };
      }
    }
    return { result: null, outcome: 'not_found' };
  } catch {
    return { result: null, outcome: 'provider_unavailable' };
  }
}

function buildCacheKey({ title, artists, albumTitle, durationMs }) {
  const normalized = [
    normalizeText(title),
    normalizeText(artists.join(' ')),
    normalizeText(albumTitle),
    Math.round((Number(durationMs) || 0) / 1000),
  ].join('|');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function getCached(cacheKey) {
  const entry = lyricsCache.get(cacheKey);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    lyricsCache.delete(cacheKey);
    return undefined;
  }
  return entry.value;
}

function setCached(cacheKey, value, ttlMs) {
  lyricsCache.put(cacheKey, {
    value,
    expiresAt: Date.now() + ttlMs,
  });
}

async function lookupLyrics({ title, artists, albumTitle = '', durationMs = 0, isPrivateUpload = false } = {}) {
  if (isPrivateUpload) {
    return { status: 'unavailable', reason: 'private_upload' };
  }

  const cleanTitle = String(title || '').trim();
  const cleanArtists = (Array.isArray(artists) ? artists : [artists])
    .map((a) => String(a || '').trim())
    .filter(Boolean);
  const cleanAlbum = String(albumTitle || '').trim();
  const cleanDurationMs = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0
    ? Number(durationMs)
    : 0;

  if (!cleanTitle || cleanArtists.length === 0) {
    return { status: 'unavailable', reason: 'not_found' };
  }

  const cacheKey = buildCacheKey({
    title: cleanTitle,
    artists: cleanArtists,
    albumTitle: cleanAlbum,
    durationMs: cleanDurationMs,
  });

  const cached = getCached(cacheKey);
  if (cached !== undefined) return cached;
  if (inFlightLyrics.has(cacheKey)) return inFlightLyrics.get(cacheKey);

  const lookup = (async () => {
    const outcomes = [];

    // 1. Primary: LRCLIB
    const lrclib = await fetchFromLrclib({
      title: cleanTitle,
      artists: cleanArtists,
      albumTitle: cleanAlbum,
      durationMs: cleanDurationMs,
    });
    if (lrclib.result) {
      setCached(cacheKey, lrclib.result, POSITIVE_CACHE_TTL_MS);
      return lrclib.result;
    }
    outcomes.push(lrclib.outcome);

    // 2. Secondary: pinned genius-lyrics@4.4.7 (opt-in)
    const geniusScrape = await fetchFromGeniusLyricsPackage({
      title: cleanTitle,
      artists: cleanArtists,
      durationMs: cleanDurationMs,
    });
    if (geniusScrape.result) {
      setCached(cacheKey, geniusScrape.result, POSITIVE_CACHE_TTL_MS);
      return geniusScrape.result;
    }
    outcomes.push(geniusScrape.outcome);

    // 3. Tertiary: Official Genius API search (link_only)
    const geniusApi = await fetchFromGeniusApiLinkOnly({
      title: cleanTitle,
      artists: cleanArtists,
      durationMs: cleanDurationMs,
    });
    if (geniusApi.result) {
      setCached(cacheKey, geniusApi.result, POSITIVE_CACHE_TTL_MS);
      return geniusApi.result;
    }
    outcomes.push(geniusApi.outcome);

    let reason = 'not_found';
    if (outcomes.includes('rate_limited')) {
      reason = 'rate_limited';
    } else if (outcomes.includes('provider_unavailable')) {
      reason = 'provider_unavailable';
    } else if (outcomes.every((o) => o === 'unconfigured')) {
      reason = 'unconfigured';
    }

    const unavailable = { status: 'unavailable', reason };
    setCached(cacheKey, unavailable, NEGATIVE_CACHE_TTL_MS);
    return unavailable;
  })().finally(() => {
    inFlightLyrics.delete(cacheKey);
  });

  inFlightLyrics.set(cacheKey, lookup);
  return lookup;
}

module.exports = {
  parseSyncedLyrics,
  isTrustedGeniusUrl,
  lookupLyrics,
  resetLyricsServiceState,
};
