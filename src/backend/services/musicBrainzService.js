const crypto = require('crypto');
const db = require('../config/db');
const { LRUCache } = require('../../dsa');
const { invalidateSearchTrie } = require('./dsaRegistry');
const { normalizeText, tokenOverlapRatio } = require('./trackMatcher');

const CACHE_TTL_DAYS = 7;
const MIN_RECORDING_SCORE = 95;
const CREDITS_POSITIVE_TTL_MS = 6 * 60 * 60 * 1000;
const CREDITS_NEGATIVE_TTL_MS = 5 * 60 * 1000;
const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PRECISION_RE = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/;
const GENERIC_TAGS = new Set(['music', 'favorite', 'favorites', 'seen live', 'albums i own', 'my music', 'unknown']);
const inFlight = new Map();
const localCache = new Map();
const creditsCache = new LRUCache(250);
const creditsInFlight = new Map();
let localFallbackNextSlotAt = 0;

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
  localFallbackNextSlotAt = Math.max(now, localFallbackNextSlotAt) + 1000;
  if (waitMs > 0) await sleep(waitMs);
}

async function fetchMusicBrainzJson(url, timeoutMs = 4500) {
  const userAgent = getMusicBrainzUserAgent();
  if (!userAgent) return { ok: false, status: 0, data: null, unconfigured: true };
  await reserveCreditsRequestSlot();
  try {
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': userAgent,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { ok: false, status: response.status, data: null };
    }
    const data = await response.json();
    return { ok: true, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: null, networkError: true };
  }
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

function selectUnambiguousRecording(candidates, { isrc, title, artists, durationMs }, isIsrcLookup = false) {
  const list = Array.isArray(candidates) ? candidates.filter((c) => c && MBID_RE.test(String(c.id || ''))) : [];
  if (list.length === 0) return null;

  const normalizedIsrc = String(isrc || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
  const wantedDuration = Number(durationMs) || 0;
  const durationDiff = (rec) => {
    const len = Number(rec.length) || 0;
    return wantedDuration > 0 && len > 0 ? Math.abs(wantedDuration - len) : Infinity;
  };

  if (isIsrcLookup && normalizedIsrc) {
    const matchingIsrc = list.filter((rec) => {
      const recIsrcs = (rec.isrcs || []).map((v) => String(v).replace(/[^a-z0-9]/gi, '').toUpperCase());
      return recIsrcs.length === 0 || recIsrcs.includes(normalizedIsrc);
    });
    if (matchingIsrc.length === 1) return matchingIsrc[0];
    if (matchingIsrc.length > 1) {
      // Disambiguate strictly by title + credited artist + duration when multiple recordings share an ISRC
      const refined = matchingIsrc.filter((rec) =>
        confidentRecordingMatch({ ...rec, score: Number(rec.score) || 100 }, { isrc: '', title, artists, durationMs })
      );
      if (refined.length === 1) return refined[0];
      if (refined.length > 1) {
        const distinctTitles = new Set(refined.map((r) => normalizeText(r.title)));
        const distinctArtists = new Set(refined.map((r) => normalizeText(extractArtistCredit(r))));
        if (distinctTitles.size === 1 && distinctArtists.size === 1) {
          refined.sort((a, b) => durationDiff(a) - durationDiff(b));
          return refined[0];
        }
      }
      return null; // Ambiguous ISRC collision
    }
    return null;
  }

  const confident = list.filter((rec) => confidentRecordingMatch(rec, { isrc, title, artists, durationMs }));
  if (confident.length === 0) return null;
  if (confident.length === 1) return confident[0];

  confident.sort((a, b) => {
    const scoreDiff = (Number(b.score) || 0) - (Number(a.score) || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return durationDiff(a) - durationDiff(b);
  });

  const [first, second] = confident;
  const firstScore = Number(first.score) || 0;
  const secondScore = Number(second.score) || 0;
  if (firstScore - secondScore >= 5) return first;

  const sameTitle = normalizeText(first.title) === normalizeText(second.title);
  const sameArtist = normalizeText(extractArtistCredit(first)) === normalizeText(extractArtistCredit(second));
  if (sameTitle && sameArtist) {
    const d1 = durationDiff(first);
    const d2 = durationDiff(second);
    if (Number.isFinite(d1) && Number.isFinite(d2) && d1 <= 2000 && d2 - d1 >= 3000) {
      return first;
    }
  }
  return null;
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

async function lookupMusicBrainzCredits(metadata = {}) {
  const contact = String(process.env.MUSICBRAINZ_CONTACT || '').trim();
  if (!contact) {
    return { credits: [], sources: [], partial: false, status: 'empty' };
  }

  const isrc = String(metadata.isrc || '').trim();
  const title = String(metadata.title || '').trim();
  const artists = (Array.isArray(metadata.artists) ? metadata.artists : [metadata.artists])
    .map((a) => String(a || '').trim())
    .filter(Boolean);
  const durationMs = Number(metadata.durationMs ?? metadata.duration_ms) || 0;
  const albumTitle = String(metadata.albumTitle || metadata.album_title || '').trim();

  if (!isrc && (!title || artists.length === 0)) {
    return { credits: [], sources: [], partial: false, status: 'empty' };
  }

  const key = `credits:${cacheKeyFor({ isrc, title, artists })}:${Math.round(durationMs / 1000)}`;
  if (!metadata.skipCache) {
    const cached = getCachedCredits(key);
    if (cached !== undefined) return cached;
  }
  if (creditsInFlight.has(key)) return creditsInFlight.get(key);

  const work = (async () => {
    let matchedRecording = null;
    let searchError = false;

    if (isrc) {
      const cleanIsrc = isrc.replace(/[^a-z0-9]/gi, '').toUpperCase();
      if (cleanIsrc) {
        const res = await fetchMusicBrainzJson(
          `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(`isrc:${cleanIsrc}`)}&fmt=json&limit=5`
        );
        if (!res.ok) {
          searchError = true;
        } else {
          matchedRecording = selectUnambiguousRecording(
            res.data?.recordings,
            { isrc: cleanIsrc, title, artists, durationMs },
            true
          );
        }
      }
    }

    if (!matchedRecording && !searchError && title && artists.length > 0) {
      const escapedTitle = title.replace(/["\\]/g, ' ');
      const primaryArtist = artists[0].replace(/["\\]/g, ' ');
      const query = `recording:"${escapedTitle}" AND artist:"${primaryArtist}"`;
      const res = await fetchMusicBrainzJson(
        `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(query)}&fmt=json&limit=5`
      );
      if (!res.ok) {
        searchError = true;
      } else {
        matchedRecording = selectUnambiguousRecording(
          res.data?.recordings,
          { isrc, title, artists, durationMs },
          false
        );
      }
    }

    if (!matchedRecording) {
      const result = searchError
        ? { credits: [], sources: [], partial: true, status: 'partial' }
        : { credits: [], sources: [], partial: false, status: 'empty' };
      if (!metadata.skipCache) setCachedCredits(key, result, CREDITS_NEGATIVE_TTL_MS);
      return result;
    }

    const recordingId = String(matchedRecording.id);
    const recordingUrl = `https://musicbrainz.org/recording/${recordingId}`;
    if (!isSafeHttpsUrl(recordingUrl)) {
      const empty = { credits: [], sources: [], partial: false, status: 'empty' };
      if (!metadata.skipCache) setCachedCredits(key, empty, CREDITS_NEGATIVE_TTL_MS);
      return empty;
    }

    const detailRes = await fetchMusicBrainzJson(
      `https://musicbrainz.org/ws/2/recording/${encodeURIComponent(recordingId)}?inc=artist-credits+artist-rels+work-rels+work-level-rels+releases+isrcs&fmt=json`
    );

    if (!detailRes.ok || !detailRes.data) {
      const partialResult = {
        credits: [],
        sources: [{ provider: 'MusicBrainz', url: recordingUrl }],
        partial: true,
        status: 'partial',
      };
      if (!metadata.skipCache) setCachedCredits(key, partialResult, CREDITS_NEGATIVE_TTL_MS);
      return partialResult;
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
            `https://musicbrainz.org/ws/2/release/${encodeURIComponent(releaseId)}?inc=labels&fmt=json`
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

    const result = {
      credits,
      ...(release ? { release } : {}),
      sources,
      partial,
      status,
    };
    if (!metadata.skipCache) {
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
  chooseGenre,
  lookupMusicBrainzGenre,
  lookupMusicBrainzCredits,
  resetMusicBrainzCreditsCache,
  enrichTrackGenre,
  searchMusicBrainzArtists,
  scheduleTrackGenreEnrichment,
  reserveGlobalRequestSlot,
};
