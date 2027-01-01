const crypto = require('crypto');
const db = require('../config/db');
const { LRUCache } = require('../../dsa');
const { invalidateSearchTrie } = require('./dsaRegistry');
const { normalizeCanonicalGenre } = require('../providers/baseAdapter');
const {
  normalizeText,
  tokenOverlapRatio,
  hasVersionMismatch,
  stripDiacritics,
} = require('./trackMatcher');
const discogsService = require('./discogsService');

const CACHE_TTL_DAYS = 7;
const MIN_RECORDING_SCORE = 95;
const CREDITS_POSITIVE_TTL_MS = 6 * 60 * 60 * 1000;
const CREDITS_NEGATIVE_TTL_MS = 5 * 60 * 1000;
const CREDITS_DEADLINE_MS = 9_000;
const MB_RETRY_DELAY_MS = 1200;
const MB_MAX_REQUEST_ATTEMPTS = 2;
const MB_RATE_LIMIT_SPACING_MICROSECONDS = 1_100_000;
const RETRYABLE_MB_STATUSES = new Set([429, 502, 503, 504]);
const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PRECISION_RE = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/;
const GENERIC_TAGS = new Set(['music', 'favorite', 'favorites', 'seen live', 'albums i own', 'my music', 'unknown']);
const NON_CONFLICTING_EDITION_RE = /\b(?:\d{4}\s+)?(?:remaster(?:ed)?|radio\s+edit|single\s+version|album\s+version|original\s+mix|explicit|clean|deluxe|bonus\s+track|stereo|mono)\b/gi;

const inFlight = new Map();
const localCache = new Map();
const creditsCache = new LRUCache(250);
const creditsInFlight = new Map();
let localFallbackNextSlotAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getMusicBrainzRetryDelayMs() {
  const raw = String(process.env.MUSICBRAINZ_RETRY_DELAY_MS ?? '').trim();
  if (!raw) return MB_RETRY_DELAY_MS;
  const configured = Number(raw);
  return Number.isFinite(configured) && configured >= 0 ? Math.min(configured, 5000) : MB_RETRY_DELAY_MS;
}

function isRetryableMbStatus(status) {
  return RETRYABLE_MB_STATUSES.has(Number(status));
}

function mbHttpErrorKind(status) {
  if (status === 429 || status === 503) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'error';
}

function normalizeTitleForMatching(rawTitle) {
  const stripped = stripDiacritics(String(rawTitle || ''))
    // Strip featuring clauses in parens/brackets or inline
    .replace(/\((?:[^)]*\b(?:feat\.?|ft\.?|featuring)\b[^)]*)\)/gi, ' ')
    .replace(/\[(?:[^\]]*\b(?:feat\.?|ft\.?|featuring)\b[^\]]*)\]/gi, ' ')
    .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.+$/i, ' ')
    // Strip non-conflicting edition suffixes inside parens/brackets or trailing "- Remastered"
    .replace(/\(([^)]*)\)|\[([^\]]*)\]/g, (full, p1, p2) => {
      const inner = (p1 || p2 || '').trim();
      const remainder = inner.replace(NON_CONFLICTING_EDITION_RE, '').replace(/[^a-z0-9]/gi, '').trim();
      return remainder === '' ? ' ' : full;
    })
    .replace(/\s+[-–—]\s+([^–—-]+)$/, (full, suffix) => {
      const remainder = String(suffix || '').replace(NON_CONFLICTING_EDITION_RE, '').replace(/[^a-z0-9]/gi, '').trim();
      return remainder === '' ? ' ' : full;
    });
  return normalizeText(stripped);
}

function cacheKeyFor({ isrc, title, artists, albumTitle = '' }) {
  const parts = [
    String(isrc || '').replace(/[^a-z0-9]/gi, '').toUpperCase(),
    normalizeText(title),
    normalizeText(Array.isArray(artists) ? artists.join(' ') : artists),
  ];
  const normAlbum = normalizeText(albumTitle);
  if (normAlbum) {
    parts.push(normAlbum);
  }
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}

function extractArtistCreditEntries(recording) {
  return (recording['artist-credit'] || [])
    .map((credit) => ({
      name: String(credit?.name || credit?.artist?.name || '').trim(),
      joinphrase: String(credit?.joinphrase || ''),
    }))
    .filter((entry) => entry.name);
}

function extractArtistCredit(recording) {
  return extractArtistCreditEntries(recording)
    .map((entry) => entry.name)
    .join(' ');
}

function splitCorroboratedArtists(artists, recordingCreditEntries = []) {
  const rawList = (Array.isArray(artists) ? artists : [artists])
    .map((a) => String(a || '').trim())
    .filter(Boolean);
  const fullPhrase = rawList.join(' ');
  const hasMultipleRecordingCredits = recordingCreditEntries.length > 1;
  const hasJoinEvidence = recordingCreditEntries.some((e) => /[,&]|feat|ft\.|and|with|x/i.test(e.joinphrase));

  const expanded = [];
  for (const entry of rawList) {
    // Always safe to split on explicit comma or featuring delimiters
    const commaFeatParts = entry
      .split(/\s*(?:,|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i)
      .map((s) => s.trim())
      .filter(Boolean);
    if (commaFeatParts.length > 1) {
      expanded.push(...commaFeatParts);
      continue;
    }
    // Split on '&' ONLY when corroborated by multi-credit evidence on the recording
    if ((hasMultipleRecordingCredits || hasJoinEvidence) && /\s+&\s+/.test(entry)) {
      const ampParts = entry.split(/\s+&\s+/).map((s) => s.trim()).filter(Boolean);
      if (ampParts.length > 1) {
        expanded.push(...ampParts);
        continue;
      }
    }
    expanded.push(entry);
  }

  return {
    fullPhrase,
    individual: [...new Set(expanded)],
  };
}

function computeArtistMatchScore(artists, recording) {
  const creditEntries = extractArtistCreditEntries(recording);
  if (creditEntries.length === 0) return 0;

  const recordingCreditText = creditEntries.map((e) => e.name).join(' ');
  const { fullPhrase, individual } = splitCorroboratedArtists(artists, creditEntries);
  if (!fullPhrase) return 0;

  // 1. Direct full-string match (preserves single band names like "Simon & Garfunkel")
  const directOverlap = tokenOverlapRatio(fullPhrase, recordingCreditText);
  if (directOverlap >= 0.8) return directOverlap;

  // 2. Corroborated individual artist comparison when multiple credits/tokens exist
  const normRecordingArtists = creditEntries.map((e) => normalizeText(e.name)).filter(Boolean);
  const normTargetArtists = individual.map((a) => normalizeText(a)).filter(Boolean);
  if (normTargetArtists.length === 0 || normRecordingArtists.length === 0) return directOverlap;

  let matchedTargets = 0;
  for (const targetArtist of normTargetArtists) {
    if (
      normRecordingArtists.some(
        (recArtist) => recArtist === targetArtist || tokenOverlapRatio(targetArtist, recArtist) >= 0.8
      )
    ) {
      matchedTargets += 1;
    }
  }
  const targetRatio = matchedTargets / normTargetArtists.length;

  let matchedRecordings = 0;
  for (const recArtist of normRecordingArtists) {
    if (
      normTargetArtists.some(
        (targetArtist) => recArtist === targetArtist || tokenOverlapRatio(targetArtist, recArtist) >= 0.8
      )
    ) {
      matchedRecordings += 1;
    }
  }
  const recRatio = matchedRecordings / normRecordingArtists.length;

  // Require primary artist match and strong coverage
  const primaryMatched = normRecordingArtists.some(
    (recArtist) => recArtist === normTargetArtists[0] || tokenOverlapRatio(normTargetArtists[0], recArtist) >= 0.8
  );
  if (primaryMatched && targetRatio >= 0.5 && recRatio >= 0.5) {
    return Math.max(directOverlap, (targetRatio + recRatio) / 2);
  }
  return directOverlap;
}

function confidentRecordingMatch(recording, { isrc, title, artists, durationMs }) {
  const score = Number(recording.score) || 0;
  if (score < MIN_RECORDING_SCORE) return false;

  const recordingArtistText = extractArtistCredit(recording);
  if (title && hasVersionMismatch({ title }, { title: recording.title, artists: recordingArtistText })) {
    return false;
  }

  const normalizedIsrc = String(isrc || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
  const recordingIsrcs = (recording.isrcs || []).map((value) => String(value).replace(/[^a-z0-9]/gi, '').toUpperCase());
  if (normalizedIsrc && recordingIsrcs.includes(normalizedIsrc)) return true;

  const normRecTitle = normalizeTitleForMatching(recording.title);
  const normTargetTitle = normalizeTitleForMatching(title);
  const titleMatch = Boolean(normRecTitle && normTargetTitle && normRecTitle === normTargetTitle);
  const artistMatch = computeArtistMatchScore(artists, recording) >= 0.8;
  const wantedDuration = Number(durationMs) || 0;
  const resultDuration = Number(recording.length) || 0;
  const durationMatch = !wantedDuration || !resultDuration || Math.abs(wantedDuration - resultDuration) <= 10_000;
  return titleMatch && artistMatch && durationMatch;
}

function chooseGenre(recording) {
  const candidates = [
    ...(recording.genres || []).map((tag) => ({ name: tag.name, count: Number(tag.count) || 0, official: true })),
    ...(recording.tags || []).map((tag) => ({ name: tag.name, count: Number(tag.count) || 0, official: false })),
  ]
    .map((tag) => {
      const canonical = normalizeCanonicalGenre(String(tag.name || '').trim());
      return { ...tag, name: canonical };
    })
    .filter((tag) => tag.name && tag.count >= 1 && !GENERIC_TAGS.has(normalizeText(tag.name)))
    .sort((a, b) => Number(b.official) - Number(a.official) || b.count - a.count || a.name.localeCompare(b.name));
  return candidates[0] || null;
}

async function getCached(cacheKey) {
  const local = localCache.get(cacheKey);
  if (local && local.expiresAt > Date.now()) return local.value;
  const rows = await db.query(
    `SELECT payload_json FROM MusicBrainz_Cache WHERE cache_key = ? AND expires_at > NOW() LIMIT 1`,
    [cacheKey]
  ).catch(() => []);
  if (!rows.length) return undefined;
  let value;
  try {
    value = typeof rows[0].payload_json === 'string' ? JSON.parse(rows[0].payload_json) : rows[0].payload_json;
  } catch {
    return undefined;
  }
  localCache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_DAYS * 86400_000 });
  return value;
}

async function setCached(cacheKey, value, ttlDays = CACHE_TTL_DAYS) {
  const ttl = Math.max(Number(ttlDays) || 1, 1);
  localCache.set(cacheKey, { value, expiresAt: Date.now() + ttl * 86400_000 });
  await db.query(
    `INSERT INTO MusicBrainz_Cache (cache_key, payload_json, expires_at)
     VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))
     ON DUPLICATE KEY UPDATE payload_json = VALUES(payload_json), expires_at = VALUES(expires_at)`,
    [cacheKey, JSON.stringify(value || {}), ttl]
  ).catch(() => {});
}

async function reserveGlobalRequestSlot() {
  // Hold the singleton row lock across update/read so concurrent app instances
  // receive distinct one-second request slots.
  const connection = await db.getPool().getConnection();
  let waitMs = 0;
  try {
    await connection.beginTransaction();
    await connection.execute(
      `UPDATE MusicBrainz_Rate_Limit
       SET next_allowed_at = GREATEST(UTC_TIMESTAMP(), next_allowed_at) + INTERVAL ${MB_RATE_LIMIT_SPACING_MICROSECONDS} MICROSECOND
       WHERE singleton_id = 1`
    );
    const [rows] = await connection.execute(
      `SELECT GREATEST(TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(), next_allowed_at) - ${MB_RATE_LIMIT_SPACING_MICROSECONDS}, 0) AS wait_microseconds
       FROM MusicBrainz_Rate_Limit WHERE singleton_id = 1`
    );
    waitMs = Math.ceil(Number(rows[0]?.wait_microseconds || 0) / 1000);
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
  if (waitMs > 0) await sleep(waitMs);
}

async function fetchRecording(query) {
  const contact = String(process.env.MUSICBRAINZ_CONTACT || '').trim();
  if (!contact) return { ok: false, recordings: [], error: 'unconfigured', transient: false };
  const url = `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(query)}&fmt=json&limit=5&inc=genres+tags`;
  const res = await fetchMusicBrainzJson(url, 3500);
  if (!res.ok) {
    const transient = res.errorKind !== 'unconfigured' && res.errorKind !== 'error';
    return { ok: false, recordings: [], error: res.errorKind || 'unavailable', transient };
  }
  return {
    ok: true,
    recordings: Array.isArray(res.data?.recordings) ? res.data.recordings : [],
    error: null,
    transient: false,
  };
}

async function searchMusicBrainzArtists(query, limit = 30) {
  const cleanQuery = String(query || '').trim().slice(0, 80);
  if (cleanQuery.length < 2) return [];

  const contact = String(process.env.MUSICBRAINZ_CONTACT || '').trim();
  const userAgent = contact
    ? `OmniStream/1.0 (https://omni-stream.live; contact: ${contact})`
    : 'OmniStream/1.0 (https://omni-stream.live)';
  const escapedQuery = cleanQuery.replace(/["\\]/g, '\\$&');
  const url = `https://musicbrainz.org/ws/2/artist?query=${encodeURIComponent(`artist:"${escapedQuery}"`)}&fmt=json&limit=${Math.min(Math.max(Number(limit) || 30, 1), 50)}`;
  const res = await fetchMusicBrainzJson(url, 3500, userAgent);
  if (!res.ok) {
    const error = new Error(`MusicBrainz artist search returned ${res.status || 0}`);
    error.status = res.status || 0;
    throw error;
  }
  const data = res.data;
  if (!Array.isArray(data?.artists)) {
    throw new Error('MusicBrainz artist search returned an invalid response');
  }
  return data.artists
    .map((artist) => ({
      mbid: String(artist.id || '').slice(0, 64),
      name: String(artist.name || '').trim().slice(0, 150),
    }))
    .filter((artist) => artist.mbid && artist.name);
}

async function lookupMusicBrainzGenre(metadata = {}) {
  const isrc = String(metadata.isrc || '').trim();
  const title = String(metadata.title || '').trim();
  const artists = Array.isArray(metadata.artists) ? metadata.artists : [metadata.artists].filter(Boolean);
  if (!title || !artists.length || !String(process.env.MUSICBRAINZ_CONTACT || '').trim()) return null;
  const key = cacheKeyFor({ isrc, title, artists });
  const cached = await getCached(key);
  if (cached !== undefined) return cached?.genre ? cached : null;
  if (inFlight.has(key)) return inFlight.get(key);

  const lookup = (async () => {
    let match = null;
    let sawTransientError = false;

    if (isrc) {
      const outcome = await fetchRecording(`isrc:${isrc}`);
      if (!outcome.ok && outcome.transient) {
        sawTransientError = true;
      } else if (outcome.ok) {
        match = outcome.recordings.find((candidate) =>
          confidentRecordingMatch(candidate, { isrc, title, artists, durationMs: metadata.duration_ms })
        ) || null;
      }
    }
    if (!match && !sawTransientError) {
      const escapedTitle = title.replace(/["\\]/g, ' ');
      const primaryArtist = String(artists[0] || '').replace(/["\\]/g, ' ');
      const query = `recording:"${escapedTitle}" AND artist:"${primaryArtist}"`;
      const outcome = await fetchRecording(query);
      if (!outcome.ok && outcome.transient) {
        sawTransientError = true;
      } else if (outcome.ok) {
        match = outcome.recordings.find((candidate) =>
          confidentRecordingMatch(candidate, { title, artists, durationMs: metadata.duration_ms })
        ) || null;
      }
    }
    if (!match) {
      // Do NOT poison MusicBrainz_Cache with null on transient timeout/network/5xx/429 failures
      if (!sawTransientError) {
        await setCached(key, null, 1);
      }
      return null;
    }
    const tag = chooseGenre(match);
    if (!tag) {
      const noGenre = { mbid: match.id || null, match_score: Number(match.score) || 0, genre: null };
      await setCached(key, noGenre);
      return null;
    }
    const result = {
      mbid: String(match.id || '').slice(0, 64) || null,
      match_score: Number(match.score) || 0,
      genre: tag.name,
      tag_count: tag.count,
    };
    await setCached(key, result);
    return result;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, lookup);
  return lookup;
}

async function enrichTrackGenre(masterTrackId, metadata) {
  let enrichment = null;
  try {
    enrichment = await lookupMusicBrainzGenre(metadata);
  } catch {
    enrichment = null;
  }
  if (enrichment?.genre && enrichment.mbid) {
    const genreName = enrichment.genre.trim().slice(0, 80);
    const existingGenres = await db.query(`SELECT genre_id FROM Genres WHERE LOWER(genre_name) = LOWER(?) LIMIT 1`, [genreName]);
    let genreId = existingGenres[0]?.genre_id;
    if (!genreId) {
      const result = await db.query(`INSERT IGNORE INTO Genres (genre_name) VALUES (?)`, [genreName]);
      genreId = result.insertId;
      if (!genreId) {
        const rows = await db.query(`SELECT genre_id FROM Genres WHERE LOWER(genre_name) = LOWER(?) LIMIT 1`, [genreName]);
        genreId = rows[0]?.genre_id;
      }
    }
    if (!genreId) return null;
    const update = await db.query(
      `UPDATE Master_Tracks SET genre_id = ?, genre_source = 'musicbrainz'
       WHERE master_track_id = ? AND genre_source = 'unknown'`,
      [genreId, masterTrackId]
    );
    if (!update.affectedRows) return null;
    await db.query(
      `INSERT INTO Track_Metadata_Provenance
        (master_track_id, field_name, field_value, source_name, source_recording_id, match_score)
       VALUES (?, 'genre', ?, 'MusicBrainz', ?, ?)
       ON DUPLICATE KEY UPDATE field_value = VALUES(field_value), match_score = VALUES(match_score), created_at = NOW()`,
      [masterTrackId, genreName, enrichment.mbid, enrichment.match_score]
    );
    invalidateSearchTrie();
    return enrichment;
  }

  // Fallback to Discogs ONLY when MusicBrainz produced no genre, track is not a private upload, and DISCOGS_ACCESS_TOKEN is set.
  if (!metadata?.isPrivateUpload && discogsService.isConfigured()) {
    return discogsService.enrichTrackGenreFromDiscogs(masterTrackId, metadata);
  }
  return null;
}

function isSafeHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function getMusicBrainzUserAgent() {
  const contact = String(process.env.MUSICBRAINZ_CONTACT || '').trim();
  return contact
    ? `OmniStream/1.0 (https://omni-stream.live; contact: ${contact})`
    : null;
}

async function reserveCreditsRequestSlot() {
  const pool = db.getPool?.();
  if (pool && typeof pool.getConnection === 'function') {
    await reserveGlobalRequestSlot();
    return;
  }
  const now = Date.now();
  const waitMs = Math.max(0, localFallbackNextSlotAt - now);
  localFallbackNextSlotAt = Math.max(now, localFallbackNextSlotAt) + Math.ceil(MB_RATE_LIMIT_SPACING_MICROSECONDS / 1000);
  if (waitMs > 0) await sleep(waitMs);
}

async function fetchMusicBrainzJson(url, timeoutMs = 4500, userAgentOverride = null, deadlineAt = null) {
  const userAgent = userAgentOverride || getMusicBrainzUserAgent();
  if (!userAgent) return { ok: false, status: 0, data: null, unconfigured: true, errorKind: 'unconfigured' };

  let lastError = null;
  for (let attempt = 0; attempt < MB_MAX_REQUEST_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      const retryDelayMs = getMusicBrainzRetryDelayMs();
      if (deadlineAt && Date.now() + retryDelayMs >= deadlineAt) return lastError;
      await sleep(retryDelayMs);
    }
    if (deadlineAt && Date.now() >= deadlineAt) {
      return { ok: false, status: 0, data: null, errorKind: 'timeout' };
    }
    try {
      await reserveCreditsRequestSlot();
    } catch {
      return {
        ok: false,
        status: 0,
        data: null,
        networkError: true,
        errorKind: 'unavailable',
      };
    }
    if (deadlineAt && Date.now() >= deadlineAt) {
      return { ok: false, status: 0, data: null, errorKind: 'timeout' };
    }
    try {
      const requestTimeoutMs = deadlineAt
        ? Math.max(250, Math.min(timeoutMs, deadlineAt - Date.now()))
        : timeoutMs;
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': userAgent,
        },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (response.ok) {
        let data;
        try {
          data = await response.json();
        } catch {
          return { ok: false, status: response.status, data: null, errorKind: 'unavailable' };
        }
        return { ok: true, status: response.status, data, errorKind: null };
      }
      await response.text().catch(() => {});
      lastError = {
        ok: false,
        status: response.status,
        data: null,
        errorKind: mbHttpErrorKind(response.status),
      };
      if (!isRetryableMbStatus(response.status) || attempt === MB_MAX_REQUEST_ATTEMPTS - 1) {
        return lastError;
      }
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      lastError = {
        ok: false,
        status: 0,
        data: null,
        networkError: true,
        errorKind: timedOut ? 'timeout' : 'unavailable',
      };
      if (timedOut || attempt === MB_MAX_REQUEST_ATTEMPTS - 1) return lastError;
    }
  }
  return lastError;
}

function formatRelationRole(rawType, attributes = []) {
  const type = String(rawType || '').trim().toLowerCase();
  const cleanAttrs = (Array.isArray(attributes) ? attributes : [])
    .map((a) => String(a || '').trim())
    .filter(Boolean);
  if (type === 'producer') return 'Producer';
  if (type === 'co-producer') return 'Co-Producer';
  if (type === 'executive producer') return 'Executive Producer';
  if (type === 'mix' || type === 'mixer') return 'Mixing Engineer';
  if (type === 'mastering') return 'Mastering Engineer';
  if (type === 'recording' || type === 'engineer') return 'Recording Engineer';
  if (type === 'composer') return 'Composer';
  if (type === 'lyricist') return 'Lyricist';
  if (type === 'writer') return 'Songwriter';
  if (type === 'arranger') return 'Arranger';
  if (type === 'remixer') return 'Remixer';
  if (type === 'librettist') return 'Librettist';
  if (type === 'translator') return 'Translator';
  if (type === 'vocal') return cleanAttrs.length ? `Vocals (${cleanAttrs.slice(0, 2).join(', ')})` : 'Vocals';
  if (type === 'instrument') {
    return cleanAttrs.length
      ? cleanAttrs.slice(0, 2).map((a) => a.charAt(0).toUpperCase() + a.slice(1)).join(', ')
      : 'Instrumentalist';
  }
  if (type === 'performer') {
    return cleanAttrs.length
      ? cleanAttrs.slice(0, 2).map((a) => a.charAt(0).toUpperCase() + a.slice(1)).join(', ')
      : 'Performer';
  }
  if (!type) return null;
  return type
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function recordingMatchesAlbum(recording, albumTitle) {
  const normAlbum = normalizeText(albumTitle);
  if (!normAlbum) return false;
  const releases = Array.isArray(recording?.releases) ? recording.releases : [];
  return releases.some((rel) => normalizeText(rel?.title) === normAlbum);
}

function disambiguateCandidates(candidates, { albumTitle = '', durationMs = 0 }) {
  if (candidates.length === 0) return { recording: null, matchStatus: 'no_match' };
  if (candidates.length === 1) return { recording: candidates[0], matchStatus: 'matched' };

  const wantedDuration = Number(durationMs) || 0;
  const durationDiff = (rec) => {
    const len = Number(rec.length) || 0;
    return wantedDuration > 0 && len > 0 ? Math.abs(wantedDuration - len) : Infinity;
  };

  // 1. Check for a strictly unique release/album match
  if (albumTitle) {
    const albumMatched = candidates.filter((rec) => recordingMatchesAlbum(rec, albumTitle));
    if (albumMatched.length === 1) {
      return { recording: albumMatched[0], matchStatus: 'matched' };
    }
  }

  // 2. Sort by score desc, then duration proximity asc
  const sorted = [...candidates].sort((a, b) => {
    const scoreDiff = (Number(b.score) || 0) - (Number(a.score) || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return durationDiff(a) - durationDiff(b);
  });

  const [first, second] = sorted;
  const firstScore = Number(first.score) || 0;
  const secondScore = Number(second.score) || 0;
  if (firstScore - secondScore >= 5) {
    return { recording: first, matchStatus: 'matched' };
  }

  // 3. Require clear duration separation (<= 2000ms vs >= 3000ms farther) on same title+artist
  const sameTitle = normalizeTitleForMatching(first.title) === normalizeTitleForMatching(second.title);
  const sameArtist = normalizeText(extractArtistCredit(first)) === normalizeText(extractArtistCredit(second));
  if (sameTitle && sameArtist) {
    const d1 = durationDiff(first);
    const d2 = durationDiff(second);
    if (Number.isFinite(d1) && Number.isFinite(d2) && d1 <= 2000 && d2 - d1 >= 3000) {
      return { recording: first, matchStatus: 'matched' };
    }
  }

  // Ambiguous tie — do NOT arbitrarily pick candidates[0]
  return { recording: null, matchStatus: 'ambiguous' };
}

function selectUnambiguousRecordingDetailed(candidates, { isrc, title, artists, albumTitle = '', durationMs }, isIsrcLookup = false) {
  const list = Array.isArray(candidates) ? candidates.filter((c) => c && MBID_RE.test(String(c.id || ''))) : [];
  if (list.length === 0) return { recording: null, matchStatus: 'no_match' };

  const normalizedIsrc = String(isrc || '').replace(/[^a-z0-9]/gi, '').toUpperCase();

  if (isIsrcLookup && normalizedIsrc) {
    // Missing candidate ISRC is NEVER treated as ISRC proof!
    const explicitIsrcMatches = list.filter((rec) => {
      const recIsrcs = (rec.isrcs || []).map((v) => String(v).replace(/[^a-z0-9]/gi, '').toUpperCase());
      if (!recIsrcs.includes(normalizedIsrc)) return false;
      if (title && hasVersionMismatch({ title }, { title: rec.title, artists: extractArtistCredit(rec) })) {
        return false;
      }
      return true;
    });

    if (explicitIsrcMatches.length === 1) {
      return { recording: explicitIsrcMatches[0], matchStatus: 'matched' };
    }

    if (explicitIsrcMatches.length > 1) {
      const refined = explicitIsrcMatches.filter((rec) =>
        confidentRecordingMatch({ ...rec, score: Number(rec.score) || 100 }, { isrc: '', title, artists, durationMs })
      );
      if (refined.length === 1) return { recording: refined[0], matchStatus: 'matched' };
      if (refined.length > 1) {
        return disambiguateCandidates(refined, { albumTitle, durationMs });
      }
      return { recording: null, matchStatus: 'ambiguous' };
    }

    // Candidates omitting `isrcs` require full strict title + artist + duration corroboration AND uniqueness
    const omittedIsrcMatches = list.filter((rec) => {
      const recIsrcs = Array.isArray(rec.isrcs) ? rec.isrcs : [];
      if (recIsrcs.length > 0) return false;
      if (!title || !artists || artists.length === 0) return false;
      return confidentRecordingMatch({ ...rec, score: Number(rec.score) || 100 }, { isrc: '', title, artists, durationMs });
    });

    if (omittedIsrcMatches.length === 0) return { recording: null, matchStatus: 'no_match' };
    return disambiguateCandidates(omittedIsrcMatches, { albumTitle, durationMs });
  }

  const confident = list.filter((rec) => confidentRecordingMatch(rec, { isrc, title, artists, durationMs }));
  if (confident.length === 0) return { recording: null, matchStatus: 'no_match' };
  return disambiguateCandidates(confident, { albumTitle, durationMs });
}

function selectUnambiguousRecording(candidates, meta, isIsrcLookup = false) {
  return selectUnambiguousRecordingDetailed(candidates, meta, isIsrcLookup).recording;
}

function preserveReleaseDate(rawDate) {
  if (typeof rawDate !== 'string') return undefined;
  const trimmed = rawDate.trim();
  return DATE_PRECISION_RE.test(trimmed) ? trimmed : undefined;
}

function selectBestRelease(releases, albumTitle = '') {
  const valid = (Array.isArray(releases) ? releases : []).filter(
    (rel) => rel && MBID_RE.test(String(rel.id || '')) && typeof rel.title === 'string' && rel.title.trim()
  );
  if (valid.length === 0) return null;

  const official = valid.filter((rel) => String(rel.status || '').toLowerCase() === 'official');
  const pool = official.length > 0 ? official : valid;

  const normAlbum = normalizeText(albumTitle);
  if (normAlbum) {
    const albumMatched = pool.filter((rel) => normalizeText(rel.title) === normAlbum);
    if (albumMatched.length === 1) return albumMatched[0];
    if (albumMatched.length > 1) {
      albumMatched.sort((a, b) => String(a.date || '9999').localeCompare(String(b.date || '9999')));
      return albumMatched[0];
    }
  }

  const dated = pool.filter((rel) => Boolean(preserveReleaseDate(rel.date)));
  if (dated.length > 0) {
    dated.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return dated[0];
  }
  return pool.length === 1 ? pool[0] : null;
}

function extractLabelsFromRelease(releaseObj) {
  const labelInfo = Array.isArray(releaseObj?.['label-info']) ? releaseObj['label-info'] : [];
  const seen = new Set();
  const labels = [];
  for (const entry of labelInfo) {
    const name = String(entry?.label?.name || '').trim();
    if (!name || name.toLowerCase() === '[no label]') continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(name);
  }
  return labels;
}

function getCachedCredits(cacheKey) {
  const entry = creditsCache.get(cacheKey);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    creditsCache.delete(cacheKey);
    return undefined;
  }
  return entry.value;
}

function setCachedCredits(cacheKey, value, ttlMs) {
  creditsCache.put(cacheKey, {
    value,
    expiresAt: Date.now() + ttlMs,
  });
}

function resetMusicBrainzCreditsCache() {
  creditsCache.clear();
  creditsInFlight.clear();
  localFallbackNextSlotAt = 0;
}

function buildMbDiagnostic(status, reason) {
  return { provider: 'MusicBrainz', status, reason };
}

function errorKindToDiagnostic(errorKind) {
  if (errorKind === 'rate_limited') {
    return buildMbDiagnostic('rate_limited', 'MusicBrainz is busy or rate-limited; try again shortly.');
  }
  if (errorKind === 'timeout') {
    return buildMbDiagnostic('timeout', 'MusicBrainz request timed out.');
  }
  if (errorKind === 'unavailable') {
    return buildMbDiagnostic('unavailable', 'MusicBrainz is temporarily unavailable.');
  }
  return buildMbDiagnostic('error', 'MusicBrainz metadata lookup failed.');
}

async function lookupMusicBrainzCredits(metadata = {}) {
  const contact = String(process.env.MUSICBRAINZ_CONTACT || '').trim();
  if (!contact) {
    return {
      credits: [],
      sources: [],
      partial: false,
      status: 'empty',
      diagnostic: buildMbDiagnostic('unconfigured', 'MusicBrainz contact is not configured.'),
    };
  }

  const isrc = String(metadata.isrc || '').trim();
  const title = String(metadata.title || '').trim();
  const artists = (Array.isArray(metadata.artists) ? metadata.artists : [metadata.artists])
    .map((a) => String(a || '').trim())
    .filter(Boolean);
  const durationMs = Number(metadata.durationMs ?? metadata.duration_ms) || 0;
  const albumTitle = String(metadata.albumTitle || metadata.album_title || '').trim();

  if (!isrc && (!title || artists.length === 0)) {
    return {
      credits: [],
      sources: [],
      partial: false,
      status: 'empty',
      diagnostic: buildMbDiagnostic('no_match', 'Insufficient track metadata for MusicBrainz lookup.'),
    };
  }

  const key = `credits:${cacheKeyFor({ isrc, title, artists, albumTitle })}:${Math.round(durationMs / 1000)}`;
  if (!metadata.skipCache) {
    const cached = getCachedCredits(key);
    if (cached !== undefined) return cached;
  }
  if (creditsInFlight.has(key)) return creditsInFlight.get(key);

  const work = (async () => {
    const deadlineAt = Date.now() + CREDITS_DEADLINE_MS;
    let matchedRecording = null;
    let matchStatus = 'no_match';
    let searchErrorKind = null;
    let queriesIssued = 0;

    // Query round 1: ISRC lookup if available
    if (isrc) {
      const cleanIsrc = isrc.replace(/[^a-z0-9]/gi, '').toUpperCase();
      if (cleanIsrc) {
        queriesIssued += 1;
        const res = await fetchMusicBrainzJson(
          `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(`isrc:${cleanIsrc}`)}&fmt=json&limit=5`,
          4500,
          null,
          deadlineAt
        );
        if (!res.ok) {
          searchErrorKind = res.errorKind || 'unavailable';
        } else {
          const selection = selectUnambiguousRecordingDetailed(
            res.data?.recordings,
            { isrc: cleanIsrc, title, artists, albumTitle, durationMs },
            true
          );
          matchedRecording = selection.recording;
          matchStatus = selection.matchStatus;
        }
      }
    }

    // Query round 2 (bounded to max 2 search queries total, stop immediately on search error or deadline)
    if (!matchedRecording && !searchErrorKind && queriesIssued < 2 && Date.now() < deadlineAt && title && artists.length > 0) {
      queriesIssued += 1;
      const escapedTitle = title.replace(/["\\]/g, ' ');
      const primaryArtist = artists[0].replace(/["\\]/g, ' ');
      const query = `recording:"${escapedTitle}" AND artist:"${primaryArtist}"`;
      const res = await fetchMusicBrainzJson(
        `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(query)}&fmt=json&limit=5`,
        4500,
        null,
        deadlineAt
      );
      if (!res.ok) {
        searchErrorKind = res.errorKind || 'unavailable';
      } else {
        const selection = selectUnambiguousRecordingDetailed(
          res.data?.recordings,
          { isrc, title, artists, albumTitle, durationMs },
          false
        );
        matchedRecording = selection.recording;
        if (selection.matchStatus === 'ambiguous' || matchStatus !== 'ambiguous') {
          matchStatus = selection.matchStatus;
        }
      }
    }

    // Optional second query when ISRC was absent and raw title/artist query had 0 matches (e.g. accented/edition/comma artists)
    if (!matchedRecording && !searchErrorKind && queriesIssued < 2 && Date.now() < deadlineAt && title && artists.length > 0) {
      const cleanedTitle = normalizeTitleForMatching(title);
      const firstSplitArtist = artists[0].split(/\s*(?:,|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i)[0]?.trim() || artists[0];
      const changed = (cleanedTitle && cleanedTitle !== normalizeText(title))
        || (firstSplitArtist && firstSplitArtist !== artists[0]);
      if (changed) {
        queriesIssued += 1;
        const query = `recording:"${cleanedTitle.replace(/["\\]/g, ' ')}" AND artist:"${firstSplitArtist.replace(/["\\]/g, ' ')}"`;
        const res = await fetchMusicBrainzJson(
          `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(query)}&fmt=json&limit=5`,
          4500,
          null,
          deadlineAt
        );
        if (!res.ok) {
          searchErrorKind = res.errorKind || 'unavailable';
        } else {
          const selection = selectUnambiguousRecordingDetailed(
            res.data?.recordings,
            { isrc, title, artists, albumTitle, durationMs },
            false
          );
          matchedRecording = selection.recording;
          if (selection.matchStatus === 'ambiguous' || matchStatus !== 'ambiguous') {
            matchStatus = selection.matchStatus;
          }
        }
      }
    }

    if (!matchedRecording) {
      if (searchErrorKind) {
        return {
          credits: [],
          sources: [],
          partial: true,
          status: 'partial',
          diagnostic: errorKindToDiagnostic(searchErrorKind),
        };
      }
      const diagnostic = matchStatus === 'ambiguous'
        ? buildMbDiagnostic('ambiguous', 'Multiple MusicBrainz recordings matched without a unique disambiguation.')
        : buildMbDiagnostic('no_match', 'No confident MusicBrainz recording match found.');
      const result = {
        credits: [],
        sources: [],
        partial: false,
        status: 'empty',
        diagnostic,
      };
      if (!metadata.skipCache) setCachedCredits(key, result, CREDITS_NEGATIVE_TTL_MS);
      return result;
    }

    const recordingId = String(matchedRecording.id);
    const recordingUrl = `https://musicbrainz.org/recording/${recordingId}`;
    if (!isSafeHttpsUrl(recordingUrl)) {
      const empty = {
        credits: [],
        sources: [],
        partial: false,
        status: 'empty',
        diagnostic: buildMbDiagnostic('error', 'MusicBrainz returned an invalid recording reference.'),
      };
      if (!metadata.skipCache) setCachedCredits(key, empty, CREDITS_NEGATIVE_TTL_MS);
      return empty;
    }

    const detailRes = await fetchMusicBrainzJson(
      `https://musicbrainz.org/ws/2/recording/${encodeURIComponent(recordingId)}?inc=artist-credits+artist-rels+work-rels+work-level-rels+releases+isrcs&fmt=json`,
      4500,
      null,
      deadlineAt
    );

    if (!detailRes.ok || !detailRes.data) {
      return {
        credits: [],
        sources: [{ provider: 'MusicBrainz', url: recordingUrl }],
        partial: true,
        status: 'partial',
        diagnostic: errorKindToDiagnostic(detailRes.errorKind || 'unavailable'),
      };
    }

    const detail = detailRes.data;
    const credits = [];
    const seenCredits = new Set();
    const sourcesMap = new Map();
    const addSource = (url) => {
      if (isSafeHttpsUrl(url) && !sourcesMap.has(url)) {
        sourcesMap.set(url, { provider: 'MusicBrainz', url });
      }
    };
    const addCredit = (role, name, url) => {
      const cleanRole = String(role || '').trim();
      const cleanName = String(name || '').trim();
      if (!cleanRole || !cleanName || !isSafeHttpsUrl(url)) return;
      const dedupeKey = `${cleanRole.toLowerCase()}|${cleanName.toLowerCase()}`;
      if (seenCredits.has(dedupeKey)) return;
      seenCredits.add(dedupeKey);
      addSource(url);
      credits.push({
        role: cleanRole,
        name: cleanName,
        source: { provider: 'MusicBrainz', url },
      });
    };

    addSource(recordingUrl);

    for (const credit of detail['artist-credit'] || []) {
      const name = credit?.name || credit?.artist?.name || '';
      addCredit('Primary Artist', name, recordingUrl);
    }

    for (const rel of detail.relations || []) {
      if (rel?.artist?.name) {
        const role = formatRelationRole(rel.type, rel.attributes);
        if (role) addCredit(role, rel.artist.name, recordingUrl);
      }
      if (rel?.work) {
        const workId = MBID_RE.test(String(rel.work.id || '')) ? String(rel.work.id) : null;
        const workUrl = workId ? `https://musicbrainz.org/work/${workId}` : recordingUrl;
        for (const workRel of rel.work.relations || []) {
          if (workRel?.artist?.name) {
            const role = formatRelationRole(workRel.type, workRel.attributes);
            if (role) addCredit(role, workRel.artist.name, workUrl);
          }
        }
      }
    }

    let partial = false;
    let release;
    const chosenRelease = selectBestRelease(detail.releases, albumTitle);
    if (chosenRelease) {
      const releaseId = String(chosenRelease.id);
      const releaseUrl = `https://musicbrainz.org/release/${releaseId}`;
      if (isSafeHttpsUrl(releaseUrl)) {
        let labels = extractLabelsFromRelease(chosenRelease);
        if (labels.length === 0 && !Array.isArray(chosenRelease['label-info'])) {
          const releaseDetail = await fetchMusicBrainzJson(
            `https://musicbrainz.org/ws/2/release/${encodeURIComponent(releaseId)}?inc=labels&fmt=json`,
            4500,
            null,
            deadlineAt
          );
          if (releaseDetail.ok && releaseDetail.data) {
            labels = extractLabelsFromRelease(releaseDetail.data);
          } else {
            partial = true;
          }
        }
        const releaseDate = preserveReleaseDate(chosenRelease.date);
        addSource(releaseUrl);
        release = {
          title: String(chosenRelease.title).trim(),
          ...(releaseDate ? { date: releaseDate } : {}),
          ...(labels.length > 0 ? { labels } : {}),
          source: { provider: 'MusicBrainz', url: releaseUrl },
        };
      }
    }

    const sources = [...sourcesMap.values()];
    const hasData = credits.length > 0 || Boolean(release);
    const status = partial ? 'partial' : (hasData ? 'complete' : 'empty');
    const diagnostic = partial
      ? buildMbDiagnostic('partial', 'MusicBrainz recording found, but release label details were incomplete.')
      : (hasData
          ? buildMbDiagnostic('ok', 'MusicBrainz recording credits matched.')
          : buildMbDiagnostic('no_match', 'MusicBrainz recording contained no credited relationships.'));

    const result = {
      credits,
      ...(release ? { release } : {}),
      sources,
      partial,
      status,
      diagnostic,
    };
    if (!metadata.skipCache && !partial) {
      setCachedCredits(key, result, hasData ? CREDITS_POSITIVE_TTL_MS : CREDITS_NEGATIVE_TTL_MS);
    }
    return result;
  })().finally(() => {
    creditsInFlight.delete(key);
  });

  creditsInFlight.set(key, work);
  return work;
}

function scheduleTrackGenreEnrichment(masterTrackId, metadata) {
  if (!masterTrackId) return;
  setImmediate(() => {
    enrichTrackGenre(masterTrackId, metadata).catch(() => {});
  });
}

module.exports = {
  cacheKeyFor,
  confidentRecordingMatch,
  selectUnambiguousRecording,
  selectUnambiguousRecordingDetailed,
  chooseGenre,
  lookupMusicBrainzGenre,
  lookupMusicBrainzCredits,
  resetMusicBrainzCreditsCache,
  enrichTrackGenre,
  searchMusicBrainzArtists,
  scheduleTrackGenreEnrichment,
  reserveGlobalRequestSlot,
};
