const crypto = require('crypto');
const db = require('../config/db');
const { LRUCache } = require('../../dsa');
const { invalidateSearchTrie } = require('./dsaRegistry');
const {
  normalizeCanonicalGenre,
  chooseCanonicalGenre,
} = require('../providers/baseAdapter');
const {
  normalizeText,
  tokenOverlapRatio,
  hasVersionMismatch,
  stripDiacritics,
} = require('./trackMatcher');

const DISCOGS_ORIGIN = 'https://api.discogs.com';
const DISCOGS_WEB_RELEASE_PREFIX = 'https://www.discogs.com/release/';
const REQUEST_TIMEOUT_MS = 4500;
const MAX_CONCURRENT_REQUESTS = 2;
const POSITIVE_TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const AUTH_ERROR_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_RELEASE_DETAIL_FETCHES = 3;
const DURATION_TOLERANCE_MS = 10_000;

const COMPILATION_ARTIST_RE = /^(?:various|various artists|v\.?a\.?|compilation)$/i;
const COMPILATION_FORMAT_RE = /\bcompilation\b/i;

const genreCache = new LRUCache(250);
const inFlight = new Map();
let activeRequests = 0;
const requestQueue = [];
let rateLimitCooldownUntil = 0;
let authCooldownUntil = 0;

function getToken() {
  return String(process.env.DISCOGS_ACCESS_TOKEN || '').trim();
}

function isConfigured() {
  return Boolean(getToken());
}

function getUserAgent() {
  const contact = String(process.env.MUSICBRAINZ_CONTACT || '').trim();
  const safeContact = contact && !contact.includes(getToken() || '\u0000')
    ? contact.replace(/[\r\n]+/g, ' ').slice(0, 120)
    : '';
  return safeContact
    ? `OmniStream/1.0 (+https://omni-stream.live; contact: ${safeContact})`
    : 'OmniStream/1.0 (+https://omni-stream.live)';
}

function parseDiscogsReleaseId(raw) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  const str = String(raw || '').trim();
  const match = str.match(/^(?:release:)?([1-9]\d{0,11})$/i);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function buildDiscogsReleaseUrl(releaseId) {
  const id = parseDiscogsReleaseId(releaseId);
  return id ? `${DISCOGS_WEB_RELEASE_PREFIX}${id}` : null;
}

function acquireSlot() {
  if (activeRequests < MAX_CONCURRENT_REQUESTS) {
    activeRequests += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    requestQueue.push(resolve);
  });
}

function releaseSlot() {
  if (requestQueue.length > 0) {
    const next = requestQueue.shift();
    next();
  } else {
    activeRequests = Math.max(0, activeRequests - 1);
  }
}

function parseRetryAfterSeconds(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) return Math.min(Math.ceil(num), 300);
  const ts = Date.parse(raw);
  if (!Number.isNaN(ts)) {
    const diff = Math.ceil((ts - Date.now()) / 1000);
    if (diff > 0) return Math.min(diff, 300);
  }
  return null;
}

async function fetchDiscogsJson(pathnameAndQuery) {
  const token = getToken();
  if (!token) {
    return { ok: false, status: 0, error: 'unconfigured', transient: false };
  }
  const now = Date.now();
  if (now < authCooldownUntil) {
    return { ok: false, status: 401, error: 'auth_error', transient: true };
  }
  if (now < rateLimitCooldownUntil) {
    return { ok: false, status: 429, error: 'rate_limited', transient: true };
  }

  // Strictly enforce fixed HTTPS origin https://api.discogs.com
  const targetUrl = new URL(pathnameAndQuery, DISCOGS_ORIGIN);
  if (targetUrl.origin !== DISCOGS_ORIGIN || targetUrl.protocol !== 'https:') {
    return { ok: false, status: 0, error: 'invalid_url', transient: false };
  }

  await acquireSlot();
  try {
    const res = await fetch(targetUrl.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': getUserAgent(),
        Authorization: `Discogs token=${token}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const remainingHeader = res.headers?.get?.('x-discogs-ratelimit-remaining');
    if (remainingHeader !== null && remainingHeader !== undefined && remainingHeader !== '') {
      const remaining = Number(remainingHeader);
      if (Number.isFinite(remaining) && remaining <= 1) {
        rateLimitCooldownUntil = Math.max(rateLimitCooldownUntil, Date.now() + 15_000);
      }
    }

    if (res.status === 429) {
      const retrySec = parseRetryAfterSeconds(res.headers);
      const cooldownMs = retrySec ? retrySec * 1000 : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
      rateLimitCooldownUntil = Date.now() + cooldownMs;
      return { ok: false, status: 429, error: 'rate_limited', transient: true };
    }
    if (res.status === 401 || res.status === 403) {
      authCooldownUntil = Date.now() + AUTH_ERROR_COOLDOWN_MS;
      return { ok: false, status: res.status, error: 'auth_error', transient: true };
    }
    if (res.status >= 500) {
      return { ok: false, status: res.status, error: 'upstream_error', transient: true };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: 'http_error', transient: false };
    }

    const data = await res.json();
    return { ok: true, status: res.status, data, transient: false };
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      error: timedOut ? 'timeout' : 'network_error',
      transient: true,
    };
  } finally {
    releaseSlot();
  }
}

function parseDiscogsDurationMs(rawDuration) {
  if (typeof rawDuration !== 'string') return 0;
  const trimmed = rawDuration.trim();
  const match = trimmed.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return 0;
  if (match[3] !== undefined) {
    return (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000;
  }
  return (Number(match[1]) * 60 + Number(match[2])) * 1000;
}

function stripDiscogsDisambiguator(name) {
  return stripDiacritics(String(name || ''))
    .replace(/\s*\(\d+\)\s*$/g, '')
    .trim();
}

function isCompilationRelease(release) {
  const artists = Array.isArray(release?.artists) ? release.artists : [];
  if (artists.some((a) => COMPILATION_ARTIST_RE.test(stripDiscogsDisambiguator(a?.name)))) {
    return true;
  }
  if (typeof release?.artists_sort === 'string' && COMPILATION_ARTIST_RE.test(stripDiscogsDisambiguator(release.artists_sort))) {
    return true;
  }
  const formats = Array.isArray(release?.formats) ? release.formats : [];
  for (const fmt of formats) {
    const descs = Array.isArray(fmt?.descriptions) ? fmt.descriptions : [];
    if (descs.some((d) => COMPILATION_FORMAT_RE.test(String(d || '')))) {
      return true;
    }
  }
  return false;
}

function isCompilationSearchResult(result) {
  const titleStr = String(result?.title || '').trim();
  const dashIdx = titleStr.indexOf(' - ');
  if (dashIdx > 0) {
    const left = stripDiscogsDisambiguator(titleStr.slice(0, dashIdx));
    if (COMPILATION_ARTIST_RE.test(left)) return true;
  }
  const formats = Array.isArray(result?.format) ? result.format : [];
  if (formats.some((f) => COMPILATION_FORMAT_RE.test(String(f || '')))) {
    return true;
  }
  return false;
}

function extractReleaseGenres(release) {
  const genres = Array.isArray(release?.genres) ? release.genres : [];
  const styles = Array.isArray(release?.styles) ? release.styles : [];
  // Prefer specific styles when canonical and valid, then official Discogs genres
  const weighted = [
    ...styles.map((name) => ({ name, count: 2, official: true })),
    ...genres.map((name) => ({ name, count: 1, official: true })),
  ];
  return chooseCanonicalGenre(weighted);
}

function scoreTrackOnRelease(release, { title, artists, durationMs, albumTitle }) {
  if (!release || isCompilationRelease(release)) return null;

  const releaseGenre = extractReleaseGenres(release);
  if (!releaseGenre) return null;

  const releaseArtists = (Array.isArray(release.artists) ? release.artists : [])
    .map((a) => stripDiscogsDisambiguator(a?.name))
    .filter(Boolean);
  if (releaseArtists.length === 0) return null;

  const targetArtistsText = artists.join(' ');
  const normTargetTitle = normalizeText(title);
  if (!normTargetTitle) return null;

  const tracklist = Array.isArray(release.tracklist) ? release.tracklist : [];
  let bestTrackScore = 0;
  let bestDurationDiff = Infinity;

  for (const entry of tracklist) {
    if (!entry || (entry.type_ && String(entry.type_).toLowerCase() !== 'track')) continue;
    const entryTitle = String(entry.title || '').trim();
    if (!entryTitle) continue;
    if (hasVersionMismatch({ title }, { title: entryTitle, artists: releaseArtists })) {
      continue;
    }

    const normEntryTitle = normalizeText(entryTitle);
    const titleSim = normEntryTitle === normTargetTitle
      ? 1
      : tokenOverlapRatio(title, entryTitle);
    if (titleSim < 0.85) continue;

    const trackArtists = (Array.isArray(entry.artists) && entry.artists.length > 0
      ? entry.artists.map((a) => stripDiscogsDisambiguator(a?.name)).filter(Boolean)
      : releaseArtists);
    if (trackArtists.some((a) => COMPILATION_ARTIST_RE.test(a))) continue;

    const artistSim = tokenOverlapRatio(targetArtistsText, trackArtists.join(' '));
    if (artistSim < 0.75) continue;

    const entryDurationMs = parseDiscogsDurationMs(entry.duration);
    const wantedMs = Number(durationMs) || 0;
    let durationScore = 0;
    let diffMs = Infinity;
    if (wantedMs > 0 && entryDurationMs > 0) {
      diffMs = Math.abs(wantedMs - entryDurationMs);
      if (diffMs > DURATION_TOLERANCE_MS) continue;
      durationScore = diffMs <= 3000 ? 15 : 10;
    }

    let score = Math.round(titleSim * 50) + Math.round(artistSim * 35) + durationScore;
    if (albumTitle && normalizeText(release.title) === normalizeText(albumTitle)) {
      score = Math.min(100, score + 8);
    }

    if (score > bestTrackScore || (score === bestTrackScore && diffMs < bestDurationDiff)) {
      bestTrackScore = score;
      bestDurationDiff = diffMs;
    }
  }

  if (bestTrackScore < 82) return null;

  return {
    releaseId: parseDiscogsReleaseId(release.id),
    genre: releaseGenre,
    score: Math.min(100, bestTrackScore),
    durationDiffMs: bestDurationDiff,
  };
}

function cacheKeyFor({ title, artists, albumTitle, durationMs }) {
  const normalized = [
    normalizeText(title),
    normalizeText(artists.join(' ')),
    normalizeText(albumTitle || ''),
    Math.round((Number(durationMs) || 0) / 1000),
  ].join('|');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function getCached(key) {
  const entry = genreCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    genreCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function setCached(key, value, ttlMs) {
  genreCache.put(key, { value, expiresAt: Date.now() + ttlMs });
}

function resetDiscogsCache() {
  genreCache.clear();
  inFlight.clear();
  rateLimitCooldownUntil = 0;
  authCooldownUntil = 0;
}

async function lookupDiscogsGenre(metadata = {}) {
  if (!isConfigured()) return null;
  if (metadata.isPrivateUpload) return null;

  const title = String(metadata.title || '').trim();
  const artists = (Array.isArray(metadata.artists) ? metadata.artists : [metadata.artists])
    .map((a) => String(a || '').trim())
    .filter(Boolean);
  const albumTitle = String(metadata.albumTitle || metadata.album_title || '').trim();
  const durationMs = Number(metadata.durationMs ?? metadata.duration_ms) || 0;

  if (!title || artists.length === 0) return null;
  if (artists.some((a) => COMPILATION_ARTIST_RE.test(a))) return null;

  const key = cacheKeyFor({ title, artists, albumTitle, durationMs });
  if (!metadata.skipCache) {
    const cached = getCached(key);
    if (cached !== undefined) return cached;
  }
  if (inFlight.has(key)) return inFlight.get(key);

  const work = (async () => {
    const params = new URLSearchParams({
      type: 'release',
      track: title.slice(0, 120),
      artist: artists[0].slice(0, 120),
      per_page: '5',
    });
    if (albumTitle) {
      params.set('release_title', albumTitle.slice(0, 120));
    }

    const searchRes = await fetchDiscogsJson(`/database/search?${params.toString()}`);
    if (!searchRes.ok) {
      // NEVER cache transient errors (429/5xx/timeout/401/403) as negative hits
      if (!searchRes.transient && !metadata.skipCache) {
        setCached(key, null, NEGATIVE_TTL_MS);
      }
      return null;
    }

    const rawResults = Array.isArray(searchRes.data?.results) ? searchRes.data.results : [];
    const candidateIds = [];
    for (const item of rawResults) {
      if (isCompilationSearchResult(item)) continue;
      const relId = parseDiscogsReleaseId(item?.id);
      if (!relId || candidateIds.includes(relId)) continue;
      candidateIds.push(relId);
      if (candidateIds.length >= MAX_RELEASE_DETAIL_FETCHES) break;
    }

    if (candidateIds.length === 0) {
      if (!metadata.skipCache) setCached(key, null, NEGATIVE_TTL_MS);
      return null;
    }

    const matches = [];
    let sawTransient = false;
    for (const relId of candidateIds) {
      const relRes = await fetchDiscogsJson(`/releases/${relId}`);
      if (!relRes.ok) {
        if (relRes.transient) {
          sawTransient = true;
          break;
        }
        continue;
      }
      const scored = scoreTrackOnRelease(relRes.data, {
        title,
        artists,
        durationMs,
        albumTitle,
      });
      if (scored && scored.releaseId) {
        matches.push(scored);
      }
    }

    if (matches.length === 0) {
      if (!sawTransient && !metadata.skipCache) {
        setCached(key, null, NEGATIVE_TTL_MS);
      }
      return null;
    }

    matches.sort((a, b) => b.score - a.score || a.durationDiffMs - b.durationDiffMs);

    if (matches.length > 1) {
      const [first, second] = matches;
      const sameGenre = first.genre.toLowerCase() === second.genre.toLowerCase();
      if (!sameGenre && first.score - second.score < 5) {
        // Ambiguous tie across conflicting genres — strictly decline
        if (!metadata.skipCache) setCached(key, null, NEGATIVE_TTL_MS);
        return null;
      }
    }

    const winner = matches[0];
    const releaseUrl = buildDiscogsReleaseUrl(winner.releaseId);
    const result = {
      release_id: winner.releaseId,
      source_recording_id: `release:${winner.releaseId}`,
      release_url: releaseUrl,
      genre: winner.genre,
      match_score: winner.score,
    };

    if (!metadata.skipCache) setCached(key, result, POSITIVE_TTL_MS);
    return result;
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, work);
  return work;
}

function isGenreSourceEnumError(err) {
  return Boolean(
    err
    && (err.code === 'WARN_DATA_TRUNCATED'
      || err.code === 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD'
      || err.errno === 1265)
  );
}

async function enrichTrackGenreFromDiscogs(masterTrackId, metadata = {}) {
  if (!masterTrackId || !isConfigured() || metadata.isPrivateUpload) return null;
  const enrichment = await lookupDiscogsGenre(metadata);
  if (!enrichment?.genre || !enrichment.release_id) return null;

  const genreName = normalizeCanonicalGenre(enrichment.genre);
  if (!genreName) return null;

  const existingGenres = await db.query(
    `SELECT genre_id FROM Genres WHERE LOWER(genre_name) = LOWER(?) LIMIT 1`,
    [genreName]
  );
  let genreId = existingGenres[0]?.genre_id;
  if (!genreId) {
    const insertGenre = await db.query(`INSERT IGNORE INTO Genres (genre_name) VALUES (?)`, [genreName]);
    genreId = insertGenre.insertId;
    if (!genreId) {
      const rows = await db.query(
        `SELECT genre_id FROM Genres WHERE LOWER(genre_name) = LOWER(?) LIMIT 1`,
        [genreName]
      );
      genreId = rows[0]?.genre_id;
    }
  }
  if (!genreId) return null;

  let update;
  try {
    update = await db.query(
      `UPDATE Master_Tracks SET genre_id = ?, genre_source = 'provider'
       WHERE master_track_id = ? AND genre_source = 'unknown'`,
      [genreId, masterTrackId]
    );
  } catch (err) {
    if (!isGenreSourceEnumError(err)) throw err;
    update = await db.query(
      `UPDATE Master_Tracks SET genre_id = ?, genre_source = 'preserved'
       WHERE master_track_id = ? AND genre_source = 'unknown'`,
      [genreId, masterTrackId]
    );
  }

  if (!update?.affectedRows) return null;

  await db.query(
    `INSERT INTO Track_Metadata_Provenance
      (master_track_id, field_name, field_value, source_name, source_recording_id, match_score)
     VALUES (?, 'genre', ?, 'Discogs', ?, ?)
     ON DUPLICATE KEY UPDATE field_value = VALUES(field_value), match_score = VALUES(match_score), created_at = NOW()`,
    [masterTrackId, genreName, enrichment.source_recording_id, enrichment.match_score]
  ).catch(() => {});

  invalidateSearchTrie();
  return { ...enrichment, genre: genreName };
}

module.exports = {
  isConfigured,
  parseDiscogsReleaseId,
  buildDiscogsReleaseUrl,
  lookupDiscogsGenre,
  enrichTrackGenreFromDiscogs,
  resetDiscogsCache,
};
