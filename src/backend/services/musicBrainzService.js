const crypto = require('crypto');
const db = require('../config/db');
const { invalidateSearchTrie } = require('./dsaRegistry');
const { normalizeText, tokenOverlapRatio } = require('./trackMatcher');

const CACHE_TTL_DAYS = 7;
const MIN_RECORDING_SCORE = 95;
const GENERIC_TAGS = new Set(['music', 'favorite', 'favorites', 'seen live', 'albums i own', 'my music', 'unknown']);
const inFlight = new Map();
const localCache = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cacheKeyFor({ isrc, title, artists }) {
  const normalized = [String(isrc || '').replace(/[^a-z0-9]/gi, '').toUpperCase(), normalizeText(title), normalizeText(Array.isArray(artists) ? artists.join(' ') : artists)]
    .join('|');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function extractArtistCredit(recording) {
  return (recording['artist-credit'] || [])
    .map((credit) => credit?.name || credit?.artist?.name || '')
    .filter(Boolean)
    .join(' ');
}

function confidentRecordingMatch(recording, { isrc, title, artists, durationMs }) {
  const score = Number(recording.score) || 0;
  if (score < MIN_RECORDING_SCORE) return false;
  const normalizedIsrc = String(isrc || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
  const recordingIsrcs = (recording.isrcs || []).map((value) => String(value).replace(/[^a-z0-9]/gi, '').toUpperCase());
  if (normalizedIsrc && recordingIsrcs.includes(normalizedIsrc)) return true;

  const titleMatch = normalizeText(recording.title) === normalizeText(title);
  const artistText = Array.isArray(artists) ? artists.join(' ') : String(artists || '');
  const artistMatch = tokenOverlapRatio(artistText, extractArtistCredit(recording)) >= 0.8;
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
    .map((tag) => ({ ...tag, name: String(tag.name || '').trim().slice(0, 80) }))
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
       SET next_allowed_at = GREATEST(UTC_TIMESTAMP(), next_allowed_at) + INTERVAL 1 SECOND
       WHERE singleton_id = 1`
    );
    const [rows] = await connection.execute(
      `SELECT GREATEST(TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(), next_allowed_at) - 1000000, 0) AS wait_microseconds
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
  if (!contact) return null;
  await reserveGlobalRequestSlot();
  const url = `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(query)}&fmt=json&limit=5&inc=genres+tags`;
  try {
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': `OmniStream/1.0 (https://omni-stream.live; contact: ${contact})`,
      },
      signal: AbortSignal.timeout(3500),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data.recordings) ? data.recordings : [];
  } catch {
    return null;
  }
}

async function searchMusicBrainzArtists(query, limit = 30) {
  const cleanQuery = String(query || '').trim().slice(0, 80);
  if (cleanQuery.length < 2) return [];

  await reserveGlobalRequestSlot();
  const contact = String(process.env.MUSICBRAINZ_CONTACT || '').trim();
  const userAgent = contact
    ? `OmniStream/1.0 (https://omni-stream.live; contact: ${contact})`
    : 'OmniStream/1.0 (https://omni-stream.live)';
  const escapedQuery = cleanQuery.replace(/["\\]/g, '\\$&');
  const url = `https://musicbrainz.org/ws/2/artist?query=${encodeURIComponent(`artist:"${escapedQuery}"`)}&fmt=json&limit=${Math.min(Math.max(Number(limit) || 30, 1), 50)}`;
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': userAgent,
    },
    signal: AbortSignal.timeout(3500),
  });
  if (!response.ok) {
    const error = new Error(`MusicBrainz artist search returned ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const data = await response.json();
  if (!Array.isArray(data.artists)) {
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
    let candidates = [];
    let match = null;
    if (isrc) {
      candidates = await fetchRecording(`isrc:${isrc}`) || [];
      match = candidates.find((candidate) => confidentRecordingMatch(candidate, { isrc, title, artists, durationMs: metadata.duration_ms })) || null;
    }
    if (!match) {
      const escapedTitle = title.replace(/["\\]/g, ' ');
      const primaryArtist = String(artists[0] || '').replace(/["\\]/g, ' ');
      const query = `recording:"${escapedTitle}" AND artist:"${primaryArtist}"`;
      candidates = await fetchRecording(query) || [];
      match = candidates.find((candidate) => confidentRecordingMatch(candidate, { title, artists, durationMs: metadata.duration_ms })) || null;
    }
    if (!match) {
      await setCached(key, null, 1);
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
  const enrichment = await lookupMusicBrainzGenre(metadata);
  if (!enrichment?.genre || !enrichment.mbid) return null;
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

function scheduleTrackGenreEnrichment(masterTrackId, metadata) {
  if (!masterTrackId) return;
  setImmediate(() => {
    enrichTrackGenre(masterTrackId, metadata).catch(() => {});
  });
}

module.exports = {
  cacheKeyFor,
  confidentRecordingMatch,
  chooseGenre,
  lookupMusicBrainzGenre,
  enrichTrackGenre,
  searchMusicBrainzArtists,
  scheduleTrackGenreEnrichment,
  reserveGlobalRequestSlot,
};
