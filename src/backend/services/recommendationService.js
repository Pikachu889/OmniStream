const db = require('../config/db');
const { ADAPTERS, normalizeArtworkUrl } = require('../providers');
const { LRUCache } = require('../../dsa');
const { normalizeText, cleanArtistName, tokenOverlapRatio } = require('./trackMatcher');
const {
  validateSuggestionsRequest,
  validateHomeRefreshRequest,
  buildContextKey,
  buildResultMix,
  normalizeTrackDescriptor,
  isAliasedToAny,
  rotateCloseCandidates,
  selectDiverseSuggestions,
  primaryArtistKeyOf,
} = require('./suggestionHelpers');
const {
  getScopedCachedTracks,
  discoverSimilarForArtist,
  discoverSimilarForTrack,
  discoverForHomeRefresh,
  buildRefreshMetadata,
  makeAllProvidersReport,
} = require('./similarityDiscovery');

const DEFAULT_LIMIT = 12;
const MIN_LIMIT = 1;
const MAX_LIMIT = 24;
const HALF_LIFE_DAYS = 21;
const MAX_LOOKBACK_DAYS = 90;
const MAX_PER_ARTIST_PER_SHELF = 2;
const RESPONSE_CACHE_TTL_MS = 60 * 1000;
const PROVIDER_CACHE_TTL_MS = 5 * 60 * 1000;
const PROVIDER_DISCOVERY_TIMEOUT_MS = 4500;
const RECENT_EXPOSURE_TTL_MS = 15 * 60 * 1000;
const RECENT_EXPOSURE_CAPACITY_PER_VIEWER = 80;
const RECENT_SERVED_TTL_MS = 15 * 60 * 1000;
const RECENT_SERVED_MAX_CONTEXTS = 24;
const RECENT_SERVED_MAX_PER_CONTEXT = 48;

// WeakMaps keyed on db.getPool() so mock pool swaps in tests never collide
const responseCacheByPool = new WeakMap();
const viewerProfileCacheByPool = new WeakMap();
const contextScoreCacheByPool = new WeakMap();
const recentExposureByPool = new WeakMap();
const recentServedRingByPool = new WeakMap();
const providerDiscoveryCache = new LRUCache(100);

function getPoolScopedCache(weakMap, capacity = 64) {
  const pool = db.getPool?.();
  if (!pool || typeof pool !== 'object') return null;
  let cache = weakMap.get(pool);
  if (!cache) {
    cache = new LRUCache(capacity);
    weakMap.set(pool, cache);
  }
  return cache;
}

function getPoolResponseCache() {
  return getPoolScopedCache(responseCacheByPool, 64);
}

function getViewerProfileCache() {
  return getPoolScopedCache(viewerProfileCacheByPool, 64);
}

function getContextScoreCache() {
  return getPoolScopedCache(contextScoreCacheByPool, 96);
}

function getViewerExposureCache(userId) {
  // NEVER read or write a shared anonymous exposure cache
  if (userId == null) return null;
  const outer = getPoolScopedCache(recentExposureByPool, 128);
  if (!outer) return null;
  const viewerKey = `u:${userId}`;
  let inner = outer.get(viewerKey);
  if (!inner) {
    inner = new LRUCache(RECENT_EXPOSURE_CAPACITY_PER_VIEWER);
    outer.put(viewerKey, inner);
  }
  return inner;
}

function getViewerServedRingCache(userId) {
  // Strictly per authenticated viewer; NEVER a shared global anonymous ring
  if (userId == null) return null;
  const outer = getPoolScopedCache(recentServedRingByPool, 128);
  if (!outer) return null;
  const viewerKey = `u:${userId}`;
  let inner = outer.get(viewerKey);
  if (!inner) {
    inner = new LRUCache(RECENT_SERVED_MAX_CONTEXTS);
    outer.put(viewerKey, inner);
  }
  return inner;
}

function getRecentServedDescs(userId, surface, contextKey) {
  if (userId == null) return [];
  const ringCache = getViewerServedRingCache(userId);
  if (!ringCache) return [];
  const slotKey = `${surface}|${contextKey}`;
  const entries = ringCache.get(slotKey);
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const now = Date.now();
  const active = entries.filter((e) => e && now - e.servedAt < RECENT_SERVED_TTL_MS);
  if (active.length !== entries.length) {
    ringCache.put(slotKey, active);
  }
  return active.map((e) => e.desc);
}

function recordRecentServedBatch(userId, surface, contextKey, tracks) {
  if (userId == null || !Array.isArray(tracks) || tracks.length === 0) return;
  const ringCache = getViewerServedRingCache(userId);
  if (!ringCache) return;
  const slotKey = `${surface}|${contextKey}`;
  const now = Date.now();
  const existing = (ringCache.get(slotKey) || []).filter(
    (e) => e && now - e.servedAt < RECENT_SERVED_TTL_MS
  );
  const existingDescs = existing.map((e) => e.desc);

  for (const track of tracks) {
    if (!track) continue;
    const desc = track.sourceKeys instanceof Set ? track : normalizeTrackDescriptor(track);
    if (isAliasedToAny(desc, existingDescs)) continue;
    existing.push({ desc, servedAt: now });
    existingDescs.push(desc);
  }

  const trimmed = existing.length > RECENT_SERVED_MAX_PER_CONTEXT
    ? existing.slice(existing.length - RECENT_SERVED_MAX_PER_CONTEXT)
    : existing;
  ringCache.put(slotKey, trimmed);
}

function clampLimit(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.floor(num), MIN_LIMIT), MAX_LIMIT);
}

function recencyDecay(timestamp) {
  if (!timestamp) return 0.5;
  const ts = timestamp instanceof Date ? timestamp.getTime() : Date.parse(String(timestamp));
  if (!Number.isFinite(ts)) return 0.5;
  const ageDays = Math.max(0, Math.min((Date.now() - ts) / 86_400_000, MAX_LOOKBACK_DAYS));
  return Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
}

function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

function normalizeIsrc(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleaned.length >= 10 ? cleaned : '';
}

function normalizedArtistList(track) {
  if (Array.isArray(track.artist_list) && track.artist_list.length > 0) {
    return track.artist_list.map((a) => normalizeText(a)).filter(Boolean);
  }
  if (Array.isArray(track.artists)) {
    return track.artists.map((a) => normalizeText(a)).filter(Boolean);
  }
  if (typeof track.artists === 'string' && track.artists.trim()) {
    return track.artists.split(',').map((a) => normalizeText(a)).filter(Boolean);
  }
  if (track.primary_artist_name) {
    const n = normalizeText(track.primary_artist_name);
    return n ? [n] : [];
  }
  return [];
}

function primaryArtistKey(track) {
  const raw = track.primary_artist_name
    || (Array.isArray(track.artists) ? track.artists[0] : String(track.artists || '').split(',')[0])
    || '';
  return normalizeText(raw) || `track:${track.master_track_id ?? `${track.provider}:${track.external_id}`}`;
}

function identityKeysForTrack(track) {
  const keys = [];
  if (track.master_track_id != null) {
    keys.push(`mt:${Number(track.master_track_id)}`);
  }
  if (track.provider && track.external_id) {
    keys.push(`${track.provider}:${String(track.external_id).trim()}`);
  }
  const isrc = normalizeIsrc(track.isrc || track.isrc_code);
  if (isrc) keys.push(`isrc:${isrc}`);

  // Exact same normalized title AND exact same sorted credited artists
  // (NEVER silently collapse same title across different credited artists)
  const normTitle = normalizeText(track.title);
  const sortedArtists = [...new Set(normalizedArtistList(track))].sort();
  if (normTitle && sortedArtists.length > 0) {
    keys.push(`ta_exact:${normTitle}|${sortedArtists.join('&&')}`);
  }
  return keys;
}

function parsePlatformSourcePairs(rawPairs) {
  const linked = [];
  if (typeof rawPairs !== 'string' || !rawPairs.trim()) return linked;
  for (const pair of rawPairs.split('||')) {
    const sep = pair.indexOf('::');
    if (sep === -1) continue;
    const provider = pair.slice(0, sep).trim();
    const externalId = pair.slice(sep + 2).trim();
    if (provider && externalId && provider !== 'Local_Upload') {
      linked.push({ provider, external_id: externalId });
    }
  }
  return linked;
}

function formatCandidateTrack(row) {
  const artistsStr = String(row.artists || '').trim();
  const artistsList = artistsStr ? artistsStr.split(', ').map((s) => s.trim()).filter(Boolean) : [];
  const durationSeconds = Number(row.duration_seconds) || 0;
  const artworkUrl = normalizeArtworkUrl(row.cover_art_url || row.artwork_url);
  const platforms = typeof row.available_platforms === 'string' && row.available_platforms.trim()
    ? row.available_platforms.split(',').map((p) => p.trim()).filter(Boolean)
    : [];
  const linkedSources = parsePlatformSourcePairs(row.platform_source_pairs);
  const primarySource = linkedSources[0] || null;

  return {
    _kind: 'local',
    master_track_id: Number(row.master_track_id),
    provider: primarySource?.provider || platforms[0] || null,
    external_id: primarySource?.external_id || null,
    linked_sources: linkedSources,
    title: String(row.title || 'Untitled Track'),
    artists: artistsStr,
    artist_list: artistsList,
    primary_artist_name: row.primary_artist_name ? String(row.primary_artist_name) : (artistsList[0] || ''),
    album_title: row.album_title ? String(row.album_title) : null,
    genre_id: row.genre_id != null ? Number(row.genre_id) : null,
    genre_name: row.genre_name ? String(row.genre_name) : null,
    duration_seconds: durationSeconds,
    duration_ms: durationSeconds * 1000,
    isrc: row.isrc_code ? String(row.isrc_code) : null,
    artwork_url: artworkUrl,
    cover_art_url: artworkUrl,
    canonical_url: null,
    embed_url: null,
    total_plays: Number(row.total_plays) || 0,
    available_sources: Number(row.available_sources) || platforms.length,
    available_platforms: platforms,
    playable: true,
  };
}

function formatLiveTrack(raw) {
  const artistsList = Array.isArray(raw.artists)
    ? raw.artists.map((a) => String(a || '').trim()).filter(Boolean)
    : [];
  const durationMs = Number.isFinite(Number(raw.duration_ms)) ? Number(raw.duration_ms) : 0;
  const artworkUrl = normalizeArtworkUrl(raw.artwork_url);
  return {
    _kind: 'live',
    provider: raw.provider,
    external_id: String(raw.external_id),
    title: String(raw.title || 'Untitled Track'),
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
    available_platforms: [raw.provider],
    playable: raw.playable !== false,
  };
}

function toSuggestionWireTrack(formatted) {
  if (formatted._kind === 'live') {
    return {
      _kind: 'live',
      master_track_id: null,
      provider: formatted.provider,
      external_id: formatted.external_id,
      title: formatted.title,
      artists: formatted.artist_list.join(', '),
      album_title: formatted.album_title,
      genre_name: formatted.genre_name,
      duration_seconds: formatted.duration_seconds,
      duration_ms: formatted.duration_ms,
      isrc: formatted.isrc,
      artwork_url: formatted.artwork_url,
      cover_art_url: formatted.cover_art_url,
      canonical_url: formatted.canonical_url,
      embed_url: formatted.embed_url,
      available_sources: 1,
      playable: formatted.playable,
    };
  }
  return {
    _kind: 'local',
    master_track_id: formatted.master_track_id,
    provider: formatted.provider || formatted.available_platforms?.[0] || null,
    external_id: formatted.external_id || null,
    title: formatted.title,
    artists: formatted.artists,
    album_title: formatted.album_title,
    genre_name: formatted.genre_name,
    duration_seconds: formatted.duration_seconds,
    duration_ms: formatted.duration_ms,
    isrc: formatted.isrc,
    artwork_url: formatted.artwork_url,
    cover_art_url: formatted.cover_art_url,
    canonical_url: formatted.canonical_url || null,
    embed_url: formatted.embed_url || null,
    available_sources: formatted.available_sources,
    playable: formatted.playable,
  };
}

function toWireTrack(formatted) {
  if (formatted._kind === 'live') {
    return {
      _kind: 'live',
      provider: formatted.provider,
      external_id: formatted.external_id,
      title: formatted.title,
      artists: formatted.artist_list,
      album_title: formatted.album_title,
      genre_name: formatted.genre_name,
      duration_seconds: formatted.duration_seconds,
      duration_ms: formatted.duration_ms,
      isrc: formatted.isrc,
      artwork_url: formatted.artwork_url,
      cover_art_url: formatted.cover_art_url,
      canonical_url: formatted.canonical_url,
      embed_url: formatted.embed_url,
      available_sources: 1,
      playable: formatted.playable,
    };
  }
  return {
    _kind: formatted._kind,
    master_track_id: formatted.master_track_id,
    title: formatted.title,
    artists: formatted.artists,
    album_title: formatted.album_title,
    genre_name: formatted.genre_name,
    duration_seconds: formatted.duration_seconds,
    duration_ms: formatted.duration_ms,
    isrc: formatted.isrc,
    artwork_url: formatted.artwork_url,
    cover_art_url: formatted.cover_art_url,
    available_sources: formatted.available_sources,
    playable: formatted.playable,
  };
}

function selectDiverseItems(scoredEntries, limit, maxPerArtist = MAX_PER_ARTIST_PER_SHELF, sharedSeen = null) {
  const chosen = [];
  const seenIdentity = sharedSeen || new Set();
  const localSeen = new Set();
  const artistCounts = new Map();

  for (const entry of scoredEntries) {
    if (chosen.length >= limit) break;
    const idKeys = identityKeysForTrack(entry.track);
    if (idKeys.some((k) => seenIdentity.has(k) || localSeen.has(k))) continue;

    const artistKey = primaryArtistKey(entry.track);
    const currentCount = artistCounts.get(artistKey) || 0;
    if (currentCount >= maxPerArtist) continue;

    idKeys.forEach((k) => {
      localSeen.add(k);
      if (sharedSeen) sharedSeen.add(k);
    });
    artistCounts.set(artistKey, currentCount + 1);
    chosen.push(entry);
  }

  return chosen;
}

function spaceAdjacentArtists(entries, { previousArtist = null, stopAtRepeat = false } = {}) {
  const remaining = [...entries];
  const ordered = [];

  while (remaining.length > 0) {
    const lastArtist = ordered.length > 0 ? primaryArtistKey(ordered[ordered.length - 1].track) : previousArtist;
    const nextIdx = remaining.findIndex((e) => primaryArtistKey(e.track) !== lastArtist);
    if (nextIdx === -1 && stopAtRepeat) break;
    const pickIdx = nextIdx !== -1 ? nextIdx : 0;
    ordered.push(remaining.splice(pickIdx, 1)[0]);
  }
  return ordered;
}

function classifyProviderStatus(err, providerName) {
  const code = err?.code || 'UPSTREAM_ERROR';
  if (code === 'NOT_CONFIGURED') {
    return { status: 'unconfigured', reason: `${providerName} credentials are not configured.` };
  }
  if (code === 'RATE_LIMITED' || code === 'QUOTA_EXCEEDED') {
    return { status: 'rate_limited', reason: `${providerName} rate limit or quota reached.` };
  }
  return { status: 'unavailable', reason: `${providerName} discovery is temporarily unavailable.` };
}

async function cachedProviderDiscovery(cacheKey, fetcher) {
  const existing = providerDiscoveryCache.get(cacheKey);
  if (existing && Date.now() < existing.expiresAt) {
    return existing.value;
  }
  const value = await fetcher();
  providerDiscoveryCache.put(cacheKey, { value, expiresAt: Date.now() + PROVIDER_CACHE_TTL_MS });
  return value;
}

async function fetchUserSignals(userId) {
  const [
    historyRows,
    canonicalListenRows,
    feedbackRows,
    likedRows,
    savedRows,
    playlistRows,
    artistInterestRows,
  ] = await Promise.all([
    db.query(
      `SELECT lh.master_track_id, lh.source_used, lh.external_id, lh.duration_listened_seconds, lh.played_at,
              lh.occurrence_id, mt.genre_id, g.genre_name, mt.isrc_code
       FROM Listening_History lh
       LEFT JOIN Master_Tracks mt ON mt.master_track_id = lh.master_track_id
       LEFT JOIN Genres g ON g.genre_id = mt.genre_id
       WHERE lh.user_id = ?
         AND lh.played_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)
       ORDER BY lh.played_at DESC
       LIMIT 400`,
      [userId]
    ).catch(() => []),
    db.query(
      `SELECT l.master_track_id, l.provider, l.external_id, l.played_at, l.listened_ms, mt.isrc_code
       FROM User_Listens l
       LEFT JOIN Master_Tracks mt ON mt.master_track_id = l.master_track_id
       WHERE l.user_id = ?
         AND l.played_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)
       ORDER BY l.played_at DESC
       LIMIT 400`,
      [userId]
    ).catch(() => []),
    db.query(
      `SELECT pf.master_track_id, pf.outcome, pf.source_used, pf.external_id, pf.measured_seconds, pf.duration_seconds, pf.created_at
       FROM Playback_Feedback pf
       WHERE pf.user_id = ?
         AND pf.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)
       ORDER BY pf.created_at DESC
       LIMIT 400`,
      [userId]
    ).catch(() => []),
    db.query(
      `SELECT master_track_id, liked_at
       FROM User_Liked_Tracks
       WHERE user_id = ?
       ORDER BY liked_at DESC
       LIMIT 200`,
      [userId]
    ).catch(() => []),
    db.query(
      `SELECT master_track_id, saved_at
       FROM User_Saved_Tracks
       WHERE user_id = ?
       ORDER BY saved_at DESC
       LIMIT 200`,
      [userId]
    ).catch(() => []),
    db.query(
      `SELECT DISTINCT pt.master_track_id, p.playlist_type, pt.added_at
       FROM Playlists p
       LEFT JOIN Playlist_Collaborators pc
         ON pc.playlist_id = p.playlist_id AND pc.user_id = ?
       INNER JOIN Playlist_Tracks pt ON pt.playlist_id = p.playlist_id
       WHERE p.owner_id = ? OR pc.user_id IS NOT NULL
       ORDER BY pt.added_at DESC
       LIMIT 250`,
      [userId, userId]
    ).catch(() => []),
    db.query(
      `SELECT uai.artist_id, a.name
       FROM User_Artist_Interests uai
       INNER JOIN Artists a ON a.artist_id = uai.artist_id
       WHERE uai.user_id = ?
       LIMIT 100`,
      [userId]
    ).catch(() => []),
  ]);

  return {
    historyRows: Array.isArray(historyRows) ? historyRows : [],
    canonicalListenRows: Array.isArray(canonicalListenRows) ? canonicalListenRows : [],
    feedbackRows: Array.isArray(feedbackRows) ? feedbackRows : [],
    likedRows: Array.isArray(likedRows) ? likedRows : [],
    savedRows: Array.isArray(savedRows) ? savedRows : [],
    playlistRows: Array.isArray(playlistRows) ? playlistRows : [],
    artistInterestRows: Array.isArray(artistInterestRows) ? artistInterestRows : [],
  };
}

async function fetchSignalTrackMetadata(trackIds, userId) {
  const uniqueIds = [...new Set(trackIds.filter((id) => Number.isInteger(id) && id > 0))].slice(0, 300);
  if (uniqueIds.length === 0) return new Map();

  const placeholders = uniqueIds.map(() => '?').join(', ');
  const rows = await db.query(
    `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.genre_id, g.genre_name, mt.isrc_code,
            (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id,
            GROUP_CONCAT(DISTINCT CONCAT(a.artist_id, '::', a.name) SEPARATOR '||') AS artist_pairs,
            GROUP_CONCAT(DISTINCT CONCAT(ps.platform, '::', ps.external_track_id) SEPARATOR '||') AS platform_source_pairs
     FROM Master_Tracks mt
     LEFT JOIN Genres g ON g.genre_id = mt.genre_id
     LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
     LEFT JOIN Artists a ON a.artist_id = ta.artist_id
     LEFT JOIN Platform_Sources ps
       ON ps.master_track_id = mt.master_track_id
       AND ps.is_available = TRUE
       AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
     WHERE mt.master_track_id IN (${placeholders})
       AND mt.status = 'Active'
       AND mt.is_demo = FALSE
       AND NOT EXISTS (
         SELECT 1 FROM Local_Uploads lu
         WHERE lu.master_track_id = mt.master_track_id
           AND lu.owner_id <> ?
       )
     GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.genre_id, g.genre_name, mt.isrc_code`,
    [...uniqueIds, userId]
  ).catch(() => []);

  const map = new Map();
  for (const row of rows) {
    const artists = [];
    if (typeof row.artist_pairs === 'string' && row.artist_pairs.trim()) {
      for (const pair of row.artist_pairs.split('||')) {
        const sep = pair.indexOf('::');
        if (sep === -1) continue;
        const id = Number(pair.slice(0, sep));
        const name = pair.slice(sep + 2).trim();
        if (Number.isInteger(id) && id > 0 && name) {
          artists.push({ artist_id: id, name });
        }
      }
    }
    map.set(Number(row.master_track_id), {
      title: row.title ? String(row.title) : null,
      duration_seconds: Number(row.duration_seconds) || 0,
      genre_id: row.genre_id != null ? Number(row.genre_id) : null,
      genre_name: row.genre_name ? String(row.genre_name) : null,
      isrc: normalizeIsrc(row.isrc_code),
      is_private_upload: row.local_upload_owner_id != null,
      artists,
      linked_sources: parsePlatformSourcePairs(row.platform_source_pairs),
    });
  }
  return map;
}

async function fetchOlderHistoryKnownDescriptors(userId, candidateTracks = []) {
  if (userId == null) return [];

  const candidateMtIds = [...new Set(
    candidateTracks
      .map((t) => Number(t?.master_track_id))
      .filter((id) => Number.isInteger(id) && id > 0)
  )].slice(0, 120);

  const candidateExtIds = [...new Set(
    candidateTracks
      .map((t) => (t?.external_id && t?.provider !== 'Local_Upload' ? String(t.external_id).trim() : ''))
      .filter(Boolean)
  )].slice(0, 120);

  const lhClauses = ['lh_old.played_at < DATE_SUB(NOW(), INTERVAL 90 DAY)'];
  const lhParams = [userId];
  if (candidateMtIds.length > 0) {
    lhClauses.push(`lh_old.master_track_id IN (${candidateMtIds.map(() => '?').join(', ')})`);
    lhParams.push(...candidateMtIds);
  }
  if (candidateExtIds.length > 0) {
    lhClauses.push(`lh_old.external_id IN (${candidateExtIds.map(() => '?').join(', ')})`);
    lhParams.push(...candidateExtIds);
  }

  const ulClauses = ['ul_old.played_at < DATE_SUB(NOW(), INTERVAL 90 DAY)'];
  const ulParams = [userId];
  if (candidateMtIds.length > 0) {
    ulClauses.push(`ul_old.master_track_id IN (${candidateMtIds.map(() => '?').join(', ')})`);
    ulParams.push(...candidateMtIds);
  }
  if (candidateExtIds.length > 0) {
    ulClauses.push(`ul_old.external_id IN (${candidateExtIds.map(() => '?').join(', ')})`);
    ulParams.push(...candidateExtIds);
  }

  const queries = [
    db.query(
      `SELECT lh_old.master_track_id, lh_old.source_used AS provider, lh_old.external_id,
              mt.title, mt.duration_seconds, mt.isrc_code,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
              GROUP_CONCAT(DISTINCT CONCAT(ps.platform, '::', ps.external_track_id) SEPARATOR '||') AS platform_source_pairs
       FROM Listening_History lh_old
       LEFT JOIN Master_Tracks mt ON mt.master_track_id = lh_old.master_track_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       LEFT JOIN Platform_Sources ps
         ON ps.master_track_id = mt.master_track_id
         AND ps.is_available = TRUE
         AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
       WHERE lh_old.user_id = ?
         AND (${lhClauses.join(' OR ')})
       GROUP BY lh_old.master_track_id, lh_old.source_used, lh_old.external_id, mt.title, mt.duration_seconds, mt.isrc_code
       LIMIT 250`,
      lhParams
    ).catch(() => []),
    db.query(
      `SELECT ul_old.master_track_id, ul_old.provider, ul_old.external_id,
              mt.title, mt.duration_seconds, mt.isrc_code,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
              GROUP_CONCAT(DISTINCT CONCAT(ps.platform, '::', ps.external_track_id) SEPARATOR '||') AS platform_source_pairs
       FROM User_Listens ul_old
       LEFT JOIN Master_Tracks mt ON mt.master_track_id = ul_old.master_track_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       LEFT JOIN Platform_Sources ps
         ON ps.master_track_id = mt.master_track_id
         AND ps.is_available = TRUE
         AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
       WHERE ul_old.user_id = ?
         AND (${ulClauses.join(' OR ')})
       GROUP BY ul_old.master_track_id, ul_old.provider, ul_old.external_id, mt.title, mt.duration_seconds, mt.isrc_code
       LIMIT 250`,
      ulParams
    ).catch(() => []),
  ];

  if (candidateMtIds.length > 0) {
    const ph = candidateMtIds.map(() => '?').join(', ');
    queries.push(
      db.query(
        `SELECT ult_old.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code,
                GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
                GROUP_CONCAT(DISTINCT CONCAT(ps.platform, '::', ps.external_track_id) SEPARATOR '||') AS platform_source_pairs
         FROM User_Liked_Tracks ult_old
         LEFT JOIN Master_Tracks mt ON mt.master_track_id = ult_old.master_track_id
         LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
         LEFT JOIN Artists a ON a.artist_id = ta.artist_id
         LEFT JOIN Platform_Sources ps
           ON ps.master_track_id = mt.master_track_id
           AND ps.is_available = TRUE
           AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
         WHERE ult_old.user_id = ?
           AND ult_old.master_track_id IN (${ph})
         GROUP BY ult_old.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code
         LIMIT 150`,
        [userId, ...candidateMtIds]
      ).catch(() => []),
      db.query(
        `SELECT ust_old.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code,
                GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
                GROUP_CONCAT(DISTINCT CONCAT(ps.platform, '::', ps.external_track_id) SEPARATOR '||') AS platform_source_pairs
         FROM User_Saved_Tracks ust_old
         LEFT JOIN Master_Tracks mt ON mt.master_track_id = ust_old.master_track_id
         LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
         LEFT JOIN Artists a ON a.artist_id = ta.artist_id
         LEFT JOIN Platform_Sources ps
           ON ps.master_track_id = mt.master_track_id
           AND ps.is_available = TRUE
           AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
         WHERE ust_old.user_id = ?
           AND ust_old.master_track_id IN (${ph})
         GROUP BY ust_old.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code
         LIMIT 150`,
        [userId, ...candidateMtIds]
      ).catch(() => [])
    );
  }

  const results = await Promise.all(queries);
  const descs = [];
  for (const rows of results) {
    for (const row of rows || []) {
      const desc = normalizeTrackDescriptor({
        master_track_id: row.master_track_id,
        provider: row.provider || row.source_used || null,
        external_id: row.external_id || null,
        isrc: row.isrc_code || row.isrc || null,
        title: row.title || null,
        artists: row.artists || [],
        duration_seconds: Number(row.duration_seconds) || 0,
        linked_sources: parsePlatformSourcePairs(row.platform_source_pairs),
      });
      if (desc.master_track_id != null || desc.sourceKeys.size > 0 || desc.isrc || desc.title) {
        descs.push(desc);
      }
    }
  }
  return descs;
}

async function fetchCandidatePool({
  userId, topArtistIds = [], topGenreIds = [], signalTrackIds = [], searchText = '', limit = 150, strictDb = false,
}) {
  const safeUserId = userId != null ? Number(userId) : null;
  const filters = [];
  const filterParams = [];

  if (topArtistIds.length > 0) {
    const ph = topArtistIds.map(() => '?').join(', ');
    filters.push(`EXISTS (SELECT 1 FROM Track_Artists ta_f WHERE ta_f.master_track_id = mt.master_track_id AND ta_f.artist_id IN (${ph}))`);
    filterParams.push(...topArtistIds);
  }
  if (topGenreIds.length > 0) {
    const ph = topGenreIds.map(() => '?').join(', ');
    filters.push(`mt.genre_id IN (${ph})`);
    filterParams.push(...topGenreIds);
  }
  if (signalTrackIds.length > 0) {
    const ph = signalTrackIds.map(() => '?').join(', ');
    filters.push(`mt.master_track_id IN (${ph})`);
    filterParams.push(...signalTrackIds);
  }
  if (searchText) {
    filters.push(`LOCATE(?, mt.title) > 0 OR LOCATE(?, al.title) > 0
      OR EXISTS (SELECT 1 FROM Track_Artists ta_q JOIN Artists a_q ON a_q.artist_id = ta_q.artist_id
        WHERE ta_q.master_track_id = mt.master_track_id AND LOCATE(?, a_q.name) > 0)`);
    filterParams.push(searchText, searchText, searchText);
  }

  const baseSelect = `
    SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays,
           mt.genre_id, g.genre_name, al.title AS album_title,
           COALESCE(al.cover_art_url, mt.artwork_url) AS cover_art_url,
           mt.artwork_url,
           COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.name END), MAX(a.name)) AS primary_artist_name,
           GROUP_CONCAT(DISTINCT a.name ORDER BY CASE WHEN ta.role = 'Primary' THEN 0 ELSE 1 END, a.name SEPARATOR ', ') AS artists,
           GROUP_CONCAT(DISTINCT a.artist_id ORDER BY a.artist_id SEPARATOR ',') AS artist_ids,
           GROUP_CONCAT(DISTINCT ps.platform ORDER BY ps.platform SEPARATOR ',') AS available_platforms,
           COUNT(DISTINCT ps.source_id) AS available_sources,
           GROUP_CONCAT(DISTINCT CONCAT(ps.platform, '::', ps.external_track_id) SEPARATOR '||') AS platform_source_pairs
    FROM Master_Tracks mt
    INNER JOIN Genres g ON g.genre_id = mt.genre_id
    LEFT JOIN Albums al ON al.album_id = mt.album_id
    LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
    LEFT JOIN Artists a ON a.artist_id = ta.artist_id
    INNER JOIN Platform_Sources ps
      ON ps.master_track_id = mt.master_track_id
      AND ps.is_available = TRUE
      AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
    WHERE mt.status = 'Active'
      AND mt.is_demo = FALSE
      AND NOT EXISTS (
        SELECT 1 FROM Local_Uploads lu
        WHERE lu.master_track_id = mt.master_track_id
      )
  `;

  const byId = new Map();

  if (filters.length > 0 && (safeUserId != null || searchText)) {
    const affinityQuery = db.query(
      `${baseSelect}
        AND (${filters.join(' OR ')})
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays,
                mt.genre_id, g.genre_name, al.title, al.cover_art_url, mt.artwork_url
       ORDER BY mt.total_plays DESC, mt.master_track_id DESC
       LIMIT ?`,
      [...filterParams, limit]
    );
    const affinityRows = strictDb ? await affinityQuery : await affinityQuery.catch(() => []);
    for (const row of affinityRows || []) {
      byId.set(Number(row.master_track_id), row);
    }
  }

  if (byId.size < limit && !searchText) {
    const popularQuery = db.query(
      `${baseSelect}
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays,
                mt.genre_id, g.genre_name, al.title, al.cover_art_url, mt.artwork_url
       ORDER BY mt.total_plays DESC, mt.master_track_id DESC
       LIMIT ?`,
      [limit]
    );
    const popularRows = strictDb ? await popularQuery : await popularQuery.catch(() => []);
    for (const row of popularRows || []) {
      const id = Number(row.master_track_id);
      if (!byId.has(id)) byId.set(id, row);
    }
  }

  return [...byId.values()];
}

async function fetchExternalDiscovery({ topGenres = [], topPublicArtists = [] }) {
  const spotifyAdapter = ADAPTERS.Spotify;
  const youtubeAdapter = ADAPTERS.YouTube;

  const sourceStatus = {
    Spotify: spotifyAdapter?.isConfigured?.()
      ? { status: 'ok' }
      : { status: 'unconfigured', reason: 'Spotify credentials are not configured.' },
    YouTube: youtubeAdapter?.isSearchConfigured?.()
      ? { status: 'ok' }
      : { status: 'unconfigured', reason: 'YouTube API key is not configured.' },
    local: { status: 'ok' },
  };

  const novelEntries = [];
  const artistPickEntries = [];

  const genreSeed = topGenres.find((g) => g && g.toLowerCase() !== 'unclassified') || null;
  const discoveryTasks = [];

  // 1. Bounded novel discovery via official Spotify /v1/search (NEVER legacy /v1/recommendations)
  if (spotifyAdapter?.isConfigured?.() && genreSeed) {
    discoveryTasks.push((async () => {
      try {
        const query = `genre:"${genreSeed.replace(/["\\]/g, '')}"`;
        const items = await cachedProviderDiscovery(`sp:genre:${query.toLowerCase()}`, async () => {
          const page = await spotifyAdapter.searchTracksPage(query, 8, {
            signal: AbortSignal.timeout(PROVIDER_DISCOVERY_TIMEOUT_MS),
          });
          return page?.items || [];
        });
        for (const item of items) {
          novelEntries.push({
            track: formatLiveTrack(item),
            score: 7.5,
            reasons: [{ kind: 'genre_affinity', label: `New ${genreSeed} discovery on Spotify` }],
            isNovelDiscovery: true,
          });
        }
      } catch (err) {
        sourceStatus.Spotify = classifyProviderStatus(err, 'Spotify');
      }
    })());
  }

  // 2. Bounded novel discovery via official YouTube search.list (music category)
  if (youtubeAdapter?.isSearchConfigured?.() && genreSeed) {
    discoveryTasks.push((async () => {
      try {
        const query = `${genreSeed} official music`;
        const items = await cachedProviderDiscovery(`yt:genre:${query.toLowerCase()}`, async () => {
          const page = await youtubeAdapter.searchTracksPage(query, 6, {
            signal: AbortSignal.timeout(PROVIDER_DISCOVERY_TIMEOUT_MS),
          });
          return page?.items || [];
        });
        for (const item of items) {
          novelEntries.push({
            track: formatLiveTrack(item),
            score: 6.5,
            reasons: [{ kind: 'genre_affinity', label: `New ${genreSeed} discovery on YouTube` }],
            isNovelDiscovery: true,
          });
        }
      } catch (err) {
        sourceStatus.YouTube = classifyProviderStatus(err, 'YouTube');
      }
    })());
  }

  // 3. Discover unheard releases across a bounded set of public artist seeds.
  if (spotifyAdapter?.isConfigured?.() && topPublicArtists.length > 0) {
    const artistSeeds = topPublicArtists.slice(0, 4);
    for (const seed of artistSeeds) {
      discoveryTasks.push((async () => {
        try {
          const normName = normalizeText(seed.name);
          if (!normName) return;
          const tracks = await cachedProviderDiscovery(`sp:artist_picks:${normName}`, async () => {
            const searchPage = await spotifyAdapter.searchCatalogPage(seed.name, 5, {
              includeEntities: true,
              signal: AbortSignal.timeout(PROVIDER_DISCOVERY_TIMEOUT_MS),
            });
            const exact = (searchPage?.artists || []).filter((a) => normalizeText(a.name) === normName);
            if (exact.length !== 1) return [];
            const catalog = await spotifyAdapter.getArtistCatalog(exact[0].external_id, {
              limit: 6,
              signal: AbortSignal.timeout(PROVIDER_DISCOVERY_TIMEOUT_MS),
            });
            return catalog?.tracks || [];
          });
          for (const item of tracks) {
            artistPickEntries.push({
              track: formatLiveTrack(item),
              score: 9.0 + seed.score * 0.5,
              reasons: [
                seed.followed
                  ? { kind: 'followed_artist', label: `More from ${seed.name} on Spotify` }
                  : { kind: 'artist_affinity', label: `More from ${seed.name} on Spotify` },
              ],
            });
          }
        } catch (err) {
          sourceStatus.Spotify = classifyProviderStatus(err, 'Spotify');
        }
      })());
    }
  }

  if (discoveryTasks.length > 0) {
    await Promise.allSettled(discoveryTasks);
  }

  return { novelEntries, artistPickEntries, sourceStatus };
}

function defaultSourceStatus(hasLocalCandidates = true) {
  return {
    Spotify: ADAPTERS.Spotify?.isConfigured?.()
      ? { status: 'ok' }
      : { status: 'unconfigured', reason: 'Spotify credentials are not configured.' },
    YouTube: ADAPTERS.YouTube?.isSearchConfigured?.()
      ? { status: 'ok' }
      : { status: 'unconfigured', reason: 'YouTube API key is not configured.' },
    local: { status: hasLocalCandidates ? 'ok' : 'empty' },
  };
}

function buildCombinedSourceStatus(providers, hasLocalCandidates = true) {
  const mapProvider = (name) => {
    const p = providers?.[name];
    if (p) {
      return {
        status: p.status,
        ...(p.reason ? { reason: p.reason } : {}),
        ...(p.retry_after_seconds != null ? { retry_after_seconds: p.retry_after_seconds } : {}),
      };
    }
    if (name === 'Spotify') {
      return ADAPTERS.Spotify?.isConfigured?.()
        ? { status: 'ok' }
        : { status: 'unconfigured', reason: 'Spotify credentials are not configured.' };
    }
    if (name === 'SoundCloud') {
      return ADAPTERS.SoundCloud?.isConfigured?.()
        ? { status: 'ok' }
        : { status: 'unconfigured', reason: 'SoundCloud credentials are not configured.' };
    }
    return ADAPTERS.YouTube?.isSearchConfigured?.()
      ? { status: 'ok' }
      : { status: 'unconfigured', reason: 'YouTube API key is not configured.' };
  };

  return {
    Spotify: mapProvider('Spotify'),
    SoundCloud: mapProvider('SoundCloud'),
    YouTube: mapProvider('YouTube'),
    local: { status: hasLocalCandidates ? 'ok' : 'empty' },
  };
}

async function buildViewerProfile(userId, { bypassCache = false, strictDb = false } = {}) {
  const profileCache = getViewerProfileCache();
  const profileKey = userId != null ? `u:${userId}` : 'anon';
  if (!bypassCache && profileCache) {
    const cached = profileCache.get(profileKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
  }

  const storeProfile = (profile) => {
    if (!bypassCache && profileCache) {
      profileCache.put(profileKey, { value: profile, expiresAt: Date.now() + RESPONSE_CACHE_TTL_MS });
    }
    return profile;
  };

  if (!userId) {
    const popularRows = await fetchCandidatePool({ userId: null, limit: 150, strictDb });
    return storeProfile({
      mode: 'cold_start',
      candidateRows: popularRows,
      knownKeys: new Set(),
      knownDescs: [],
      artistAffinity: new Map(),
      genreAffinity: new Map(),
      providerAffinity: new Map(),
      trackScoreBias: new Map(),
      topArtistIds: [],
      topPublicArtists: [],
      knownArtistNames: new Set(),
      topGenreIds: [],
      topGenreNames: [],
      preferredProviderEntry: null,
      signalTrackIds: [],
    });
  }

  const signals = await fetchUserSignals(userId);
  const positiveSignalCount =
    signals.historyRows.length
    + signals.canonicalListenRows.length
    + signals.feedbackRows.filter((r) => r.outcome === 'completed').length
    + signals.likedRows.length
    + signals.savedRows.length
    + signals.playlistRows.length
    + signals.artistInterestRows.length;

  if (positiveSignalCount === 0) {
    const popularRows = await fetchCandidatePool({ userId, limit: 150, strictDb });
    return storeProfile({
      mode: 'cold_start',
      candidateRows: popularRows,
      knownKeys: new Set(),
      knownDescs: [],
      artistAffinity: new Map(),
      genreAffinity: new Map(),
      providerAffinity: new Map(),
      trackScoreBias: new Map(),
      topArtistIds: [],
      topPublicArtists: [],
      knownArtistNames: new Set(),
      topGenreIds: [],
      topGenreNames: [],
      preferredProviderEntry: null,
      signalTrackIds: [],
    });
  }

  const knownKeys = new Set();
  const knownDescs = [];
  const addKnown = ({ masterTrackId, provider, externalId, isrc }) => {
    if (masterTrackId != null && Number.isInteger(Number(masterTrackId))) {
      knownKeys.add(`mt:${Number(masterTrackId)}`);
    }
    if (provider && externalId) {
      knownKeys.add(`${provider}:${String(externalId).trim()}`);
    }
    const cleanIsrc = normalizeIsrc(isrc);
    if (cleanIsrc) knownKeys.add(`isrc:${cleanIsrc}`);
    if (masterTrackId != null || (provider && externalId) || cleanIsrc) {
      knownDescs.push(normalizeTrackDescriptor({
        master_track_id: masterTrackId,
        provider,
        external_id: externalId,
        isrc: cleanIsrc || null,
      }));
    }
  };

  const signalTrackIds = [];
  for (const row of signals.historyRows) {
    if (row.master_track_id != null) signalTrackIds.push(Number(row.master_track_id));
    addKnown({
      masterTrackId: row.master_track_id,
      provider: row.source_used,
      externalId: row.external_id,
      isrc: row.isrc_code,
    });
  }
  for (const row of signals.canonicalListenRows) {
    if (row.master_track_id != null) signalTrackIds.push(Number(row.master_track_id));
    addKnown({
      masterTrackId: row.master_track_id,
      provider: row.provider,
      externalId: row.external_id,
      isrc: row.isrc_code,
    });
  }
  for (const row of signals.feedbackRows) {
    if (row.master_track_id != null) signalTrackIds.push(Number(row.master_track_id));
    addKnown({
      masterTrackId: row.master_track_id,
      provider: row.source_used,
      externalId: row.external_id,
    });
  }
  for (const row of signals.likedRows) {
    signalTrackIds.push(Number(row.master_track_id));
    addKnown({ masterTrackId: row.master_track_id });
  }
  for (const row of signals.savedRows) {
    signalTrackIds.push(Number(row.master_track_id));
    addKnown({ masterTrackId: row.master_track_id });
  }
  for (const row of signals.playlistRows) {
    signalTrackIds.push(Number(row.master_track_id));
    addKnown({ masterTrackId: row.master_track_id });
  }

  const trackMetaMap = await fetchSignalTrackMetadata(signalTrackIds, userId);
  for (const [mtId, meta] of trackMetaMap.entries()) {
    if (meta.isrc) knownKeys.add(`isrc:${meta.isrc}`);
    for (const src of meta.linked_sources || []) {
      knownKeys.add(`${src.provider}:${src.external_id}`);
    }
    knownDescs.push(normalizeTrackDescriptor({
      master_track_id: mtId,
      isrc: meta.isrc || null,
      title: meta.title || null,
      artists: (meta.artists || []).map((a) => a.name),
      duration_seconds: meta.duration_seconds || 0,
      linked_sources: meta.linked_sources || [],
    }));
  }

  const artistAffinity = new Map();
  const genreAffinity = new Map();
  const providerAffinity = new Map();
  const trackScoreBias = new Map();

  const ensureTrackBias = (mtId) => {
    let entry = trackScoreBias.get(mtId);
    if (!entry) {
      entry = {
        positive: 0,
        penalty: 0,
        liked: false,
        saved: false,
        playlist: false,
        blend: false,
        completed: false,
        skipped: false,
      };
      trackScoreBias.set(mtId, entry);
    }
    return entry;
  };

  const addArtistScore = (artistId, name, delta, flags = {}) => {
    if (!Number.isInteger(artistId) || artistId <= 0) return;
    let entry = artistAffinity.get(artistId);
    if (!entry) {
      entry = {
        score: 0,
        name: name || '',
        followed: false,
        fromPlays: false,
        fromCompletions: false,
        fromPublicTrack: false,
      };
      artistAffinity.set(artistId, entry);
    }
    if (name && !entry.name) entry.name = name;
    entry.score = clamp(entry.score + delta, -6, 18);
    if (flags.followed) entry.followed = true;
    if (flags.fromPlays) entry.fromPlays = true;
    if (flags.fromCompletions) entry.fromCompletions = true;
    if (flags.fromPublicTrack) entry.fromPublicTrack = true;
  };

  const addGenreScore = (genreId, name, delta) => {
    if (!Number.isInteger(genreId) || genreId <= 0) return;
    if (String(name || '').toLowerCase() === 'unclassified') return;
    let entry = genreAffinity.get(genreId);
    if (!entry) {
      entry = { score: 0, name: name || '' };
      genreAffinity.set(genreId, entry);
    }
    if (name && !entry.name) entry.name = name;
    entry.score = clamp(entry.score + delta, -4, 14);
  };

  const addProviderScore = (provider, delta) => {
    if (!provider || provider === 'Local_Upload') return;
    const prev = providerAffinity.get(provider) || 0;
    providerAffinity.set(provider, clamp(prev + delta, -4, 12));
  };

  for (const row of signals.artistInterestRows) {
    addArtistScore(Number(row.artist_id), String(row.name || '').trim(), 3.0, {
      followed: true,
      fromPublicTrack: true,
    });
  }

  for (const row of signals.historyRows) {
    const decay = recencyDecay(row.played_at);
    const qualified = Number(row.duration_listened_seconds) >= 30 || Boolean(row.occurrence_id);
    const weight = (qualified ? 1.2 : 0.4) * decay;
    addProviderScore(row.source_used, weight * 0.5);

    const mtId = row.master_track_id != null ? Number(row.master_track_id) : null;
    if (mtId) {
      const bias = ensureTrackBias(mtId);
      bias.positive = clamp(bias.positive + weight, 0, 6);
      const meta = trackMetaMap.get(mtId);
      if (meta) {
        addGenreScore(meta.genre_id, meta.genre_name, weight * 0.7);
        for (const artist of meta.artists) {
          addArtistScore(artist.artist_id, artist.name, weight * 0.9, {
            fromPlays: true,
            fromPublicTrack: !meta.is_private_upload,
          });
        }
      } else if (row.genre_id != null) {
        addGenreScore(Number(row.genre_id), row.genre_name, weight * 0.7);
      }
    }
  }

  for (const row of signals.canonicalListenRows) {
    const decay = recencyDecay(row.played_at);
    const weight = 0.8 * decay;
    addProviderScore(row.provider, weight * 0.4);
    const mtId = row.master_track_id != null ? Number(row.master_track_id) : null;
    if (mtId) {
      const bias = ensureTrackBias(mtId);
      bias.positive = clamp(bias.positive + weight * 0.5, 0, 6);
      const meta = trackMetaMap.get(mtId);
      if (meta) {
        addGenreScore(meta.genre_id, meta.genre_name, weight * 0.5);
        for (const artist of meta.artists) {
          addArtistScore(artist.artist_id, artist.name, weight * 0.6, {
            fromPlays: true,
            fromPublicTrack: !meta.is_private_upload,
          });
        }
      }
    }
  }

  for (const row of signals.feedbackRows) {
    const decay = recencyDecay(row.created_at);
    const mtId = row.master_track_id != null ? Number(row.master_track_id) : null;
    const isCompleted = row.outcome === 'completed';
    const isSkipped = row.outcome === 'skipped';

    if (isCompleted) {
      addProviderScore(row.source_used, 0.8 * decay);
      if (mtId) {
        const bias = ensureTrackBias(mtId);
        bias.completed = true;
        bias.positive = clamp(bias.positive + 2.5 * decay, 0, 8);
        const meta = trackMetaMap.get(mtId);
        if (meta) {
          addGenreScore(meta.genre_id, meta.genre_name, 1.1 * decay);
          for (const artist of meta.artists) {
            addArtistScore(artist.artist_id, artist.name, 1.5 * decay, {
              fromCompletions: true,
              fromPublicTrack: !meta.is_private_upload,
            });
          }
        }
      }
    } else if (isSkipped) {
      if (mtId) {
        const bias = ensureTrackBias(mtId);
        bias.skipped = true;
        bias.penalty = clamp(bias.penalty + 2.4 * decay, 0, 9);
        const meta = trackMetaMap.get(mtId);
        if (meta) {
          addGenreScore(meta.genre_id, meta.genre_name, -0.35 * decay);
          for (const artist of meta.artists) {
            addArtistScore(artist.artist_id, artist.name, -0.4 * decay);
          }
        }
      }
    }
  }

  for (const row of signals.likedRows) {
    const mtId = Number(row.master_track_id);
    const bias = ensureTrackBias(mtId);
    bias.liked = true;
    bias.positive = clamp(bias.positive + 3.5, 0, 10);
    const meta = trackMetaMap.get(mtId);
    if (meta) {
      addGenreScore(meta.genre_id, meta.genre_name, 1.4);
      for (const artist of meta.artists) {
        addArtistScore(artist.artist_id, artist.name, 1.8, {
          fromPlays: true,
          fromPublicTrack: !meta.is_private_upload,
        });
      }
    }
  }

  for (const row of signals.savedRows) {
    const mtId = Number(row.master_track_id);
    const bias = ensureTrackBias(mtId);
    bias.saved = true;
    bias.positive = clamp(bias.positive + 2.0, 0, 10);
    const meta = trackMetaMap.get(mtId);
    if (meta) {
      addGenreScore(meta.genre_id, meta.genre_name, 0.9);
      for (const artist of meta.artists) {
        addArtistScore(artist.artist_id, artist.name, 1.1, {
          fromPlays: true,
          fromPublicTrack: !meta.is_private_upload,
        });
      }
    }
  }

  for (const row of signals.playlistRows) {
    const mtId = Number(row.master_track_id);
    const isBlend = row.playlist_type === 'Blend';
    const bias = ensureTrackBias(mtId);
    bias.playlist = true;
    if (isBlend) bias.blend = true;
    bias.positive = clamp(bias.positive + (isBlend ? 2.2 : 1.8), 0, 10);
    const meta = trackMetaMap.get(mtId);
    if (meta) {
      addGenreScore(meta.genre_id, meta.genre_name, isBlend ? 1.0 : 0.8);
      for (const artist of meta.artists) {
        addArtistScore(artist.artist_id, artist.name, isBlend ? 1.2 : 0.9, {
          fromPlays: true,
          fromPublicTrack: !meta.is_private_upload,
        });
      }
    }
  }

  const topArtistEntries = [...artistAffinity.entries()]
    .filter(([, v]) => v.score > 0)
    .sort((a, b) => b[1].score - a[1].score);
  const topArtistIds = topArtistEntries.slice(0, 20).map(([id]) => id);
  const topPublicArtists = topArtistEntries
    .filter(([, v]) => v.fromPublicTrack && v.name)
    .map(([, v]) => v)
    .filter((artist, index, artists) =>
      artists.findIndex((other) => normalizeText(other.name) === normalizeText(artist.name)) === index
    )
    .slice(0, 4);
  const knownArtistNames = new Set(
    topArtistEntries.map(([, v]) => normalizeText(v.name)).filter(Boolean)
  );

  const topGenreEntries = [...genreAffinity.entries()]
    .filter(([, v]) => v.score > 0)
    .sort((a, b) => b[1].score - a[1].score);
  const topGenreIds = topGenreEntries.slice(0, 10).map(([id]) => id);
  const topGenreNames = topGenreEntries.map(([, v]) => v.name).filter(Boolean);

  const preferredProviderEntry = [...providerAffinity.entries()]
    .filter(([, score]) => score >= 1.5)
    .sort((a, b) => b[1] - a[1])[0] || null;

  const uniqueSignalTrackIds = [...new Set(signalTrackIds)].slice(0, 100);
  const candidateRows = await fetchCandidatePool({
    userId,
    topArtistIds,
    topGenreIds,
    signalTrackIds: uniqueSignalTrackIds,
    limit: 150,
    strictDb,
  });

  // Enrich knownDescs with any signal tracks present in candidateRows (covers mock pools without title on meta)
  for (const row of candidateRows) {
    const mtId = Number(row.master_track_id);
    if (knownKeys.has(`mt:${mtId}`)) {
      knownDescs.push(normalizeTrackDescriptor(formatCandidateTrack(row)));
    }
  }

  return storeProfile({
    mode: 'personalized',
    candidateRows,
    knownKeys,
    knownDescs,
    artistAffinity,
    genreAffinity,
    providerAffinity,
    trackScoreBias,
    topArtistIds,
    topPublicArtists,
    knownArtistNames,
    topGenreIds,
    topGenreNames,
    preferredProviderEntry,
    signalTrackIds: uniqueSignalTrackIds,
  });
}

async function getRecommendations({ userId = null, limit = DEFAULT_LIMIT } = {}) {
  const safeLimit = clampLimit(limit);
  const poolCache = getPoolResponseCache();
  const cacheKey = `${userId ?? 'anon'}:${safeLimit}`;
  if (poolCache) {
    const cached = poolCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
  }

  const cacheAndReturn = (result) => {
    if (poolCache) {
      poolCache.put(cacheKey, { value: result, expiresAt: Date.now() + RESPONSE_CACHE_TTL_MS });
    }
    return result;
  };

  const profile = await buildViewerProfile(userId);

  if (profile.mode === 'cold_start') {
    const coldEntries = profile.candidateRows.map((row) => ({
      track: formatCandidateTrack(row),
      score: Number(row.total_plays) || 0,
      reasons: [{ kind: 'catalog_popular', label: 'Popular in OmniStream catalog' }],
    }));

    const popularItems = selectDiverseItems(coldEntries, safeLimit);
    const autoQueueItems = spaceAdjacentArtists(popularItems).slice(0, safeLimit);

    if (userId != null && popularItems.length > 0) {
      recordRecentServedBatch(userId, 'home', 'home', popularItems.map((e) => e.track));
    }

    return cacheAndReturn({
      mode: 'cold_start',
      source_status: defaultSourceStatus(popularItems.length > 0),
      shelves: popularItems.length > 0
        ? [
            {
              id: 'popular_catalog',
              title: 'Popular on OmniStream',
              subtitle: userId
                ? 'Start playing or liking tracks to personalize your shelves'
                : 'Top playable tracks from the catalog',
              status: 'ok',
              items: popularItems.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
            },
          ]
        : [],
      autoQueue: autoQueueItems.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
    });
  }

  const {
    candidateRows,
    knownKeys,
    artistAffinity,
    genreAffinity,
    trackScoreBias,
    topPublicArtists,
    knownArtistNames,
    topGenreNames,
    preferredProviderEntry,
  } = profile;

  const externalDiscovery = await fetchExternalDiscovery({
    topGenres: topGenreNames,
    topPublicArtists,
  });

  const isKnownTrack = (track) => identityKeysForTrack(track).some((k) => knownKeys.has(k));

  const scoredCandidates = [];
  for (const row of candidateRows) {
    const track = formatCandidateTrack(row);
    const candidateArtistIds = typeof row.artist_ids === 'string' && row.artist_ids.trim()
      ? row.artist_ids.split(',').map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
      : [];

    let score = 0;
    const reasons = [];

    let bestArtistMatch = null;
    for (const aId of candidateArtistIds) {
      const aff = artistAffinity.get(aId);
      if (aff && aff.score > 0 && (!bestArtistMatch || aff.score > bestArtistMatch.score)) {
        bestArtistMatch = aff;
      }
    }
    if (bestArtistMatch) {
      score += bestArtistMatch.score * 1.4;
      if (bestArtistMatch.followed) {
        reasons.push({ kind: 'followed_artist', label: `Because you follow ${bestArtistMatch.name}` });
      } else if (bestArtistMatch.fromCompletions) {
        reasons.push({ kind: 'completed_recently', label: `Because you finished tracks by ${bestArtistMatch.name}` });
      } else {
        reasons.push({ kind: 'artist_affinity', label: `Because you listen to ${bestArtistMatch.name}` });
      }
    }

    const gAff = track.genre_id != null ? genreAffinity.get(track.genre_id) : null;
    if (gAff && gAff.score > 0 && gAff.name) {
      score += gAff.score * 0.9;
      reasons.push({ kind: 'genre_affinity', label: `Matches your ${gAff.name} listening` });
    }

    const bias = trackScoreBias.get(track.master_track_id);
    let heavilySkipped = false;
    if (bias) {
      score += bias.positive * 0.65;
      score -= bias.penalty * 1.5;
      if (bias.penalty >= 2.0 && bias.penalty > bias.positive) {
        heavilySkipped = true;
      }
      if (bias.liked) {
        reasons.push({ kind: 'liked_library', label: 'In your liked tracks' });
      } else if (bias.blend) {
        reasons.push({ kind: 'playlist_blend', label: 'From your shared blends' });
      } else if (bias.playlist) {
        reasons.push({ kind: 'playlist_blend', label: 'From your playlists' });
      } else if (bias.saved) {
        reasons.push({ kind: 'liked_library', label: 'In your saved library' });
      } else if (bias.completed) {
        reasons.push({ kind: 'completed_recently', label: 'Recently completed playback' });
      }
    }

    if (preferredProviderEntry && track.available_platforms.includes(preferredProviderEntry[0])) {
      score += 0.75;
      if (reasons.length < 2) {
        reasons.push({ kind: 'provider_preference', label: `Available on ${preferredProviderEntry[0]}` });
      }
    }

    score += Math.log10(Math.max(1, track.total_plays + 1)) * 0.35;

    if (reasons.length === 0) {
      reasons.push({ kind: 'catalog_popular', label: 'Popular in OmniStream catalog' });
    }

    const uniqueReasons = [];
    const seenKinds = new Set();
    for (const r of reasons) {
      if (!seenKinds.has(r.kind)) {
        seenKinds.add(r.kind);
        uniqueReasons.push(r);
      }
      if (uniqueReasons.length >= 2) break;
    }

    // Explicit library membership ONLY (liked, saved, playlist, or Blend — played alone is NOT membership)
    const isExplicitLibraryMember = Boolean(bias && (bias.liked || bias.saved || bias.playlist || bias.blend));

    scoredCandidates.push({
      track,
      score,
      reasons: uniqueReasons,
      heavilySkipped,
      isKnown: isKnownTrack(track),
      hasArtistSignal: Boolean(bestArtistMatch),
      isExplicitLibraryMember,
    });
  }

  scoredCandidates.sort(
    (a, b) => b.score - a.score || b.track.total_plays - a.track.total_plays || a.track.master_track_id - b.track.master_track_id
  );

  const nonSkipped = scoredCandidates.filter((c) => !c.heavilySkipped);
  const sharedCrossShelfSeen = new Set();

  // Shelf 1: `for_you` — novel discovery (unheard/unsaved, preferring artists outside user's already-known artists)
  const novelLocalOtherArtists = nonSkipped.filter((c) => !c.isKnown && !c.hasArtistSignal);
  const novelExternal = externalDiscovery.novelEntries.filter(
    (e) => !isKnownTrack(e.track) && !knownArtistNames.has(primaryArtistKey(e.track))
  );
  const novelForYouPool = [...novelLocalOtherArtists, ...novelExternal].sort((a, b) => b.score - a.score);
  const forYouEntries = selectDiverseItems(novelForYouPool, safeLimit, MAX_PER_ARTIST_PER_SHELF, sharedCrossShelfSeen);

  // Shelf 2: `artist_picks` — unheard/unsaved tracks from verified followed/interacted artists
  const unheardLocalArtistPicks = nonSkipped.filter((c) => !c.isKnown && c.hasArtistSignal);
  const unheardExternalArtistPicks = externalDiscovery.artistPickEntries.filter((e) => !isKnownTrack(e.track));
  const artistPicksPool = [...unheardLocalArtistPicks, ...unheardExternalArtistPicks].sort((a, b) => b.score - a.score);
  const artistEntries = selectDiverseItems(artistPicksPool, safeLimit, 1, sharedCrossShelfSeen);
  artistEntries.push(...selectDiverseItems(
    artistPicksPool, safeLimit - artistEntries.length, 1, sharedCrossShelfSeen
  ));

  // Shelf 3: `from_library_and_blends` — explicit liked/saved/playlist/Blend membership ONLY
  const libraryPool = nonSkipped.filter((c) => c.isExplicitLibraryMember);
  const libraryEntries = selectDiverseItems(libraryPool, safeLimit, MAX_PER_ARTIST_PER_SHELF, sharedCrossShelfSeen);

  const sourceStatus = externalDiscovery.sourceStatus;
  sourceStatus.local = { status: candidateRows.length > 0 ? 'ok' : 'empty' };

  const providerUnconfiguredNote =
    sourceStatus.Spotify.status === 'unconfigured' && sourceStatus.YouTube.status === 'unconfigured'
      ? 'Connect or configure Spotify/YouTube catalog search to expand novel discovery beyond the local catalog.'
      : 'No unheard discovery tracks available right now.';

  const shelves = [];
  if (forYouEntries.length > 0) {
    shelves.push({
      id: 'for_you',
      title: 'Recommended For You',
      subtitle: 'Fresh unheard tracks matched to your listening profile',
      status: 'ok',
      items: forYouEntries.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
    });
  } else {
    shelves.push({
      id: 'for_you',
      title: 'Recommended For You',
      subtitle: 'Fresh unheard tracks matched to your listening profile',
      status: 'empty',
      empty_reason: providerUnconfiguredNote,
      items: [],
    });
  }

  if (artistEntries.length > 0) {
    shelves.push({
      id: 'artist_picks',
      title: 'From Artists You Follow & Play',
      subtitle: 'Unheard tracks from artists in your taste profile',
      status: 'ok',
      items: artistEntries.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
    });
  } else {
    shelves.push({
      id: 'artist_picks',
      title: 'From Artists You Follow & Play',
      subtitle: 'Unheard tracks from artists in your taste profile',
      status: 'empty',
      empty_reason: 'No additional unheard tracks found for your followed artists yet.',
      items: [],
    });
  }

  if (libraryEntries.length > 0) {
    shelves.push({
      id: 'from_library_and_blends',
      title: 'From Your Library & Blends',
      subtitle: 'Favorites from your liked tracks, saved library, playlists, and blends',
      status: 'ok',
      items: libraryEntries.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
    });
  }

  const queueSeen = new Set();
  const discoveryQueue = spaceAdjacentArtists(
    selectDiverseItems([...forYouEntries, ...artistEntries, ...novelForYouPool, ...artistPicksPool],
      safeLimit, MAX_PER_ARTIST_PER_SHELF, queueSeen)
  );
  const familiarQueue = selectDiverseItems(
    [...libraryEntries, ...nonSkipped.filter((entry) => entry.isKnown)],
    safeLimit, MAX_PER_ARTIST_PER_SHELF, queueSeen
  );
  const lastDiscovery = discoveryQueue.at(-1);
  const autoQueueEntries = [...discoveryQueue, ...spaceAdjacentArtists(familiarQueue, {
    previousArtist: lastDiscovery ? primaryArtistKey(lastDiscovery.track) : null,
    stopAtRepeat: true,
  })].slice(0, safeLimit);

  if (userId != null) {
    recordRecentServedBatch(
      userId,
      'home',
      'home',
      [...forYouEntries, ...artistEntries, ...libraryEntries].map((e) => e.track)
    );
  }

  return cacheAndReturn({
    mode: 'personalized',
    source_status: sourceStatus,
    shelves,
    autoQueue: autoQueueEntries.map((e, index) => ({ track: toWireTrack(e.track), reasons: e.reasons,
      is_discovery: index < discoveryQueue.length })),
  });
}

function formatRefreshShelfItem(entry) {
  return {
    track: toWireTrack(entry.track),
    reasons: (entry.reasons || []).map((r) => ({ kind: r.kind, label: r.label })),
    is_discovery: Boolean(entry.isDiscovery),
    origin: entry.origin,
    relation: entry.relation,
    is_familiar_fallback: Boolean(entry.isFamiliarFallback),
  };
}

async function refreshHomeRecommendations({ userId = null, body = {} } = {}) {
  const { limit, rotation, page, exclude } = validateHomeRefreshRequest(body);

  // Explicit refresh MUST bypass composed cache, scoring cache, and viewer profile cache;
  // fatal DB errors propagate (strictDb: true) and are never disguised as 'exhausted'.
  const [profile, excludeDescs] = await Promise.all([
    buildViewerProfile(userId, { bypassCache: true, strictDb: true }),
    enrichExcludeDescriptors(exclude),
  ]);

  // Anonymous users NEVER read or write a shared global ring
  const recentServedDescs = userId != null ? getRecentServedDescs(userId, 'home', 'home') : [];
  const hardExclusions = [...excludeDescs, ...recentServedDescs];

  const externalRefresh = await discoverForHomeRefresh({
    topGenres: profile.topGenreNames || [],
    topPublicArtists: profile.topPublicArtists || [],
    page,
    limit,
    userId,
    allowLive: true,
  });

  const localTracks = (profile.candidateRows || []).map((row) => ({
    row,
    track: formatCandidateTrack(row),
  }));
  const allCandidateTracks = [
    ...localTracks.map((x) => x.track),
    ...externalRefresh.novelItems.map((x) => x.track),
    ...externalRefresh.artistPickItems.map((x) => x.track),
  ];

  // Bounded older-history check beyond 90d for authenticated users
  const olderHistoryDescs = userId != null
    ? await fetchOlderHistoryKnownDescriptors(userId, allCandidateTracks)
    : [];
  const allKnownDescs = [...(profile.knownDescs || []), ...olderHistoryDescs];
  const isKnownByAny = (track, desc) =>
    identityKeysForTrack(track).some((k) => profile.knownKeys.has(k))
    || (allKnownDescs.length > 0 && isAliasedToAny(desc, allKnownDescs));

  const sourceStatus = buildCombinedSourceStatus(
    externalRefresh.providers,
    profile.candidateRows.length > 0
  );

  if (profile.mode === 'cold_start') {
    const coldLocal = localTracks.map(({ row, track }) => {
      const desc = normalizeTrackDescriptor(track);
      return {
        track,
        score: Math.log10(Math.max(1, (Number(row.total_plays) || 0) + 1)) * 2.5,
        reasons: [{ kind: 'catalog_popular', label: 'Popular in OmniStream catalog' }],
        isDiscovery: true,
        origin: 'profile_discovery',
        relation: 'profile_match',
        isFamiliarFallback: false,
        _aliasDesc: desc,
      };
    });

    const coldExternal = [...externalRefresh.novelItems, ...externalRefresh.artistPickItems].map((entry) => ({
      ...entry,
      isDiscovery: true,
      isFamiliarFallback: false,
    }));

    // Filter exclusions and older-history known aliases BEFORE slicing to limit
    const eligible = [...coldExternal, ...coldLocal]
      .filter((entry) =>
        !isAliasedToAny(entry._aliasDesc, hardExclusions)
        && !isKnownByAny(entry.track, entry._aliasDesc)
      )
      .sort((a, b) => b.score - a.score);

    const rotated = rotateCloseCandidates(eligible, `home_refresh:${page}`, rotation);
    const chosen = selectDiverseSuggestions(rotated, {
      limit,
      maxPerArtist: MAX_PER_ARTIST_PER_SHELF,
      surface: 'home',
      rotation,
    });
    const autoQueueItems = spaceAdjacentArtists(chosen).slice(0, limit);

    if (userId != null && chosen.length > 0) {
      recordRecentServedBatch(userId, 'home', 'home', chosen.map((e) => e.track));
    }

    const newCount = chosen.length;
    const refresh = buildRefreshMetadata({
      requested: true,
      newCount,
      totalReturned: chosen.length,
      rotation,
      page,
      hasMore: externalRefresh.hasMore || eligible.length > chosen.length,
      fallbackUsed: false,
      providers: externalRefresh.providers,
    });

    return {
      mode: 'cold_start',
      source_status: sourceStatus,
      shelves: chosen.length > 0
        ? [
            {
              id: 'popular_catalog',
              title: 'Popular on OmniStream',
              subtitle: userId
                ? 'Fresh picks from across OmniStream and connected catalogs'
                : 'Top playable tracks and fresh discovery picks',
              status: 'ok',
              items: chosen.map(formatRefreshShelfItem),
            },
          ]
        : [],
      autoQueue: autoQueueItems.map(formatRefreshShelfItem),
      refresh,
      generated_at: new Date().toISOString(),
    };
  }

  // Personalized home refresh
  const {
    artistAffinity,
    genreAffinity,
    trackScoreBias,
    knownArtistNames,
    preferredProviderEntry,
  } = profile;

  const scoredLocal = [];
  for (const { row, track } of localTracks) {
    const desc = normalizeTrackDescriptor(track);
    const candidateArtistIds = typeof row.artist_ids === 'string' && row.artist_ids.trim()
      ? row.artist_ids.split(',').map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
      : [];

    let score = 0;
    const reasons = [];

    let bestArtistMatch = null;
    for (const aId of candidateArtistIds) {
      const aff = artistAffinity.get(aId);
      if (aff && aff.score > 0 && (!bestArtistMatch || aff.score > bestArtistMatch.score)) {
        bestArtistMatch = aff;
      }
    }
    if (bestArtistMatch) {
      score += bestArtistMatch.score * 1.4;
      if (bestArtistMatch.followed) {
        reasons.push({ kind: 'followed_artist', label: `Because you follow ${bestArtistMatch.name}` });
      } else if (bestArtistMatch.fromCompletions) {
        reasons.push({ kind: 'completed_recently', label: `Because you finished tracks by ${bestArtistMatch.name}` });
      } else {
        reasons.push({ kind: 'artist_affinity', label: `Because you listen to ${bestArtistMatch.name}` });
      }
    }

    const gAff = track.genre_id != null ? genreAffinity.get(track.genre_id) : null;
    if (gAff && gAff.score > 0 && gAff.name) {
      score += gAff.score * 0.9;
      reasons.push({ kind: 'genre_affinity', label: `Matches your ${gAff.name} listening` });
    }

    const bias = trackScoreBias.get(track.master_track_id);
    let heavilySkipped = false;
    if (bias) {
      score += bias.positive * 0.65;
      score -= bias.penalty * 1.5;
      if (bias.penalty >= 2.0 && bias.penalty > bias.positive) {
        heavilySkipped = true;
      }
      if (bias.liked) {
        reasons.push({ kind: 'liked_library', label: 'In your liked tracks' });
      } else if (bias.blend) {
        reasons.push({ kind: 'playlist_blend', label: 'From your shared blends' });
      } else if (bias.playlist) {
        reasons.push({ kind: 'playlist_blend', label: 'From your playlists' });
      } else if (bias.saved) {
        reasons.push({ kind: 'liked_library', label: 'In your saved library' });
      } else if (bias.completed) {
        reasons.push({ kind: 'completed_recently', label: 'Recently completed playback' });
      }
    }

    if (preferredProviderEntry && track.available_platforms.includes(preferredProviderEntry[0])) {
      score += 0.75;
      if (reasons.length < 2) {
        reasons.push({ kind: 'provider_preference', label: `Available on ${preferredProviderEntry[0]}` });
      }
    }

    score += Math.log10(Math.max(1, track.total_plays + 1)) * 0.35;

    if (reasons.length === 0) {
      reasons.push({ kind: 'catalog_popular', label: 'Popular in OmniStream catalog' });
    }

    const uniqueReasons = [];
    const seenKinds = new Set();
    for (const r of reasons) {
      if (!seenKinds.has(r.kind)) {
        seenKinds.add(r.kind);
        uniqueReasons.push(r);
      }
      if (uniqueReasons.length >= 2) break;
    }

    const isKnown = isKnownByAny(track, desc);
    const isExplicitLibraryMember = Boolean(bias && (bias.liked || bias.saved || bias.playlist || bias.blend));

    scoredLocal.push({
      track,
      score,
      reasons: uniqueReasons,
      heavilySkipped,
      isKnown,
      isDiscovery: !isKnown,
      hasArtistSignal: Boolean(bestArtistMatch),
      isExplicitLibraryMember,
      origin: bestArtistMatch
        ? 'catalog_artist'
        : (gAff && gAff.score > 0 ? 'catalog_similar' : 'profile_discovery'),
      relation: bestArtistMatch
        ? 'same_artist'
        : (gAff && gAff.score > 0 ? 'genre_match' : 'profile_match'),
      isFamiliarFallback: false,
      _aliasDesc: desc,
    });
  }

  // Filter exclusions BEFORE applying shelf limits
  const nonExcludedLocal = scoredLocal
    .filter((c) => !c.heavilySkipped && !isAliasedToAny(c._aliasDesc, hardExclusions))
    .sort((a, b) => b.score - a.score || b.track.total_plays - a.track.total_plays);

  const novelExternal = externalRefresh.novelItems
    .filter((e) =>
      !isAliasedToAny(e._aliasDesc, hardExclusions)
      && !isKnownByAny(e.track, e._aliasDesc)
      && !knownArtistNames.has(primaryArtistKey(e.track))
    )
    .map((e) => ({ ...e, isDiscovery: true, isFamiliarFallback: false }));

  const artistPickExternal = externalRefresh.artistPickItems
    .filter((e) =>
      !isAliasedToAny(e._aliasDesc, hardExclusions)
      && !isKnownByAny(e.track, e._aliasDesc)
    )
    .map((e) => ({ ...e, isDiscovery: true, isFamiliarFallback: false }));

  const crossShelfDescs = [];
  const takeUniqueForShelf = (pool, shelfLimit, maxPerArtist = MAX_PER_ARTIST_PER_SHELF) => {
    const available = pool.filter((e) => !isAliasedToAny(e._aliasDesc, crossShelfDescs));
    const rotated = rotateCloseCandidates(available, `home_refresh:${page}`, rotation);
    const selected = selectDiverseSuggestions(rotated, {
      limit: shelfLimit,
      maxPerArtist,
      surface: 'home',
      rotation,
    });
    for (const item of selected) {
      crossShelfDescs.push(item._aliasDesc);
    }
    return selected;
  };

  // Shelf 1: `for_you` — strictly unseen, non-excluded novel discovery
  const novelLocalOtherArtists = nonExcludedLocal.filter((c) => !c.isKnown && !c.hasArtistSignal);
  const novelForYouPool = [...novelExternal, ...novelLocalOtherArtists].sort((a, b) => b.score - a.score);
  const forYouEntries = takeUniqueForShelf(novelForYouPool, limit, MAX_PER_ARTIST_PER_SHELF);

  // Shelf 2: `artist_picks` — strictly unseen, non-excluded tracks from known/followed artists
  const unheardLocalArtistPicks = nonExcludedLocal.filter((c) => !c.isKnown && c.hasArtistSignal);
  const artistPicksPool = [...artistPickExternal, ...unheardLocalArtistPicks].sort((a, b) => b.score - a.score);
  const artistEntries = takeUniqueForShelf(artistPicksPool, limit, MAX_PER_ARTIST_PER_SHELF);

  // Shelf 3: `from_library_and_blends` — non-excluded explicit library picks (not novel discovery)
  const libraryPool = nonExcludedLocal
    .filter((c) => c.isExplicitLibraryMember)
    .map((c) => ({
      ...c,
      isDiscovery: false,
      origin: 'profile_discovery',
      relation: 'profile_match',
      isFamiliarFallback: false,
    }));
  const libraryEntries = takeUniqueForShelf(libraryPool, limit, MAX_PER_ARTIST_PER_SHELF);

  const shelves = [
    forYouEntries.length > 0
      ? {
          id: 'for_you',
          title: 'Recommended For You',
          subtitle: 'Fresh unheard tracks matched to your listening profile',
          status: 'ok',
          items: forYouEntries.map(formatRefreshShelfItem),
        }
      : {
          id: 'for_you',
          title: 'Recommended For You',
          subtitle: 'Fresh unheard tracks matched to your listening profile',
          status: 'empty',
          empty_reason: 'No additional unheard discovery tracks available right now.',
          items: [],
        },
    artistEntries.length > 0
      ? {
          id: 'artist_picks',
          title: 'From Artists You Follow & Play',
          subtitle: 'Unheard tracks from artists in your taste profile',
          status: 'ok',
          items: artistEntries.map(formatRefreshShelfItem),
        }
      : {
          id: 'artist_picks',
          title: 'From Artists You Follow & Play',
          subtitle: 'Unheard tracks from artists in your taste profile',
          status: 'empty',
          empty_reason: 'No additional unheard tracks found for your followed artists yet.',
          items: [],
        },
  ];

  if (libraryEntries.length > 0) {
    shelves.push({
      id: 'from_library_and_blends',
      title: 'From Your Library & Blends',
      subtitle: 'Favorites from your liked tracks, saved library, playlists, and blends',
      status: 'ok',
      items: libraryEntries.map(formatRefreshShelfItem),
    });
  }

  // Compose autoQueue: unseen discovery first, explicit familiar fallback ONLY if unseen pool is exhausted
  const queueDescs = [];
  const unseenQueueCandidates = [...forYouEntries, ...artistEntries, ...novelForYouPool, ...artistPicksPool]
    .filter((entry) => {
      if (isAliasedToAny(entry._aliasDesc, queueDescs)) return false;
      queueDescs.push(entry._aliasDesc);
      return true;
    });
  const discoveryQueue = spaceAdjacentArtists(
    selectDiverseSuggestions(unseenQueueCandidates, {
      limit,
      maxPerArtist: MAX_PER_ARTIST_PER_SHELF,
      surface: 'home',
      rotation,
    })
  );

  let familiarFallbackQueue = [];
  if (discoveryQueue.length === 0) {
    const fallbackCandidates = nonExcludedLocal
      .filter((entry) => entry.isKnown && !isAliasedToAny(entry._aliasDesc, discoveryQueue.map((d) => d._aliasDesc)))
      .map((entry) => ({
        ...entry,
        isDiscovery: false,
        origin: 'familiar_fallback',
        relation: 'familiar_fallback',
        isFamiliarFallback: true,
        reasons: [{ kind: 'familiar_fallback', label: 'Familiar pick from your listening' }],
      }));
    familiarFallbackQueue = selectDiverseSuggestions(fallbackCandidates, {
      limit: Math.min(limit, 6),
      maxPerArtist: MAX_PER_ARTIST_PER_SHELF,
      surface: 'home',
      rotation,
    });
  }

  const autoQueueEntries = [...discoveryQueue, ...familiarFallbackQueue].slice(0, limit);
  const fallbackUsed = familiarFallbackQueue.length > 0;

  // Record genuinely served non-fallback tracks in per-viewer ring for authenticated users
  if (userId != null) {
    const servedNew = [...forYouEntries, ...artistEntries, ...libraryEntries];
    if (servedNew.length > 0) {
      recordRecentServedBatch(userId, 'home', 'home', servedNew.map((e) => e.track));
    }
  }

  const newUnseenCount = forYouEntries.length + artistEntries.length;
  const totalReturned = forYouEntries.length + artistEntries.length + libraryEntries.length
    + (forYouEntries.length + artistEntries.length + libraryEntries.length === 0 ? familiarFallbackQueue.length : 0);

  const hasMoreCandidates =
    externalRefresh.hasMore
    || novelForYouPool.length > forYouEntries.length
    || artistPicksPool.length > artistEntries.length;

  const refresh = buildRefreshMetadata({
    requested: true,
    newCount: newUnseenCount,
    totalReturned,
    rotation,
    page,
    hasMore: hasMoreCandidates,
    fallbackUsed,
    providers: externalRefresh.providers,
  });

  return {
    mode: 'personalized',
    source_status: sourceStatus,
    shelves,
    autoQueue: autoQueueEntries.map(formatRefreshShelfItem),
    refresh,
    generated_at: new Date().toISOString(),
  };
}

function parseArtistPairs(raw) {
  const list = [];
  if (typeof raw !== 'string' || !raw.trim()) return list;
  for (const pair of raw.split('||')) {
    const sep = pair.indexOf('::');
    if (sep === -1) continue;
    const id = Number(pair.slice(0, sep));
    const name = pair.slice(sep + 2).trim();
    if (name) {
      list.push({ artist_id: Number.isInteger(id) && id > 0 ? id : null, name });
    }
  }
  return list;
}

async function resolvePlaylistContext(playlistId, userId) {
  if (playlistId == null) return null;

  const rows = await db.query(
    `SELECT playlist_id, owner_id, title, playlist_type, is_public
     FROM Playlists
     WHERE playlist_id = ?
     LIMIT 1`,
    [playlistId]
  );
  const playlist = rows?.[0];
  if (!playlist) {
    const err = new Error('Playlist not found');
    err.statusCode = 404;
    throw err;
  }

  let canAccess = false;
  if (userId && Number(playlist.owner_id) === Number(userId)) {
    canAccess = true;
  } else if (userId) {
    const collab = await db.query(
      `SELECT permission_level
       FROM Playlist_Collaborators
       WHERE playlist_id = ? AND user_id = ?
       LIMIT 1`,
      [playlistId, userId]
    );
    if (collab?.length > 0) canAccess = true;
  }
  if (!canAccess && Boolean(playlist.is_public)) {
    canAccess = true;
  }
  if (!canAccess) {
    const err = new Error('Forbidden: you do not have access to this playlist');
    err.statusCode = 403;
    throw err;
  }

  const trackRows = await db.query(
    `SELECT pt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code,
            mt.genre_id, g.genre_name,
            (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id,
            GROUP_CONCAT(DISTINCT CONCAT(a.artist_id, '::', a.name) SEPARATOR '||') AS artist_pairs,
            GROUP_CONCAT(DISTINCT CONCAT(ps.platform, '::', ps.external_track_id) SEPARATOR '||') AS platform_source_pairs
     FROM Playlist_Tracks pt
     LEFT JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
     LEFT JOIN Genres g ON g.genre_id = mt.genre_id
     LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
     LEFT JOIN Artists a ON a.artist_id = ta.artist_id
     LEFT JOIN Platform_Sources ps
       ON ps.master_track_id = mt.master_track_id
       AND ps.is_available = TRUE
       AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
     WHERE pt.playlist_id = ?
     GROUP BY pt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.genre_id, g.genre_name
     LIMIT 200`,
    [playlistId]
  ).catch(() => []);

  const seedArtistWeights = new Map();
  const seedGenreWeights = new Map();
  const seedTrackIds = [];
  const exclusionDescs = [];

  for (const row of trackRows || []) {
    const mtId = Number(row.master_track_id);
    if (!Number.isInteger(mtId) || mtId <= 0) continue;

    const isOtherPrivateUpload =
      row.local_upload_owner_id != null
      && (!userId || Number(row.local_upload_owner_id) !== Number(userId));

    if (isOtherPrivateUpload) {
      exclusionDescs.push(normalizeTrackDescriptor({ master_track_id: mtId }));
      continue;
    }

    seedTrackIds.push(mtId);
    const artists = parseArtistPairs(row.artist_pairs);
    const linkedSources = parsePlatformSourcePairs(row.platform_source_pairs);

    exclusionDescs.push(normalizeTrackDescriptor({
      master_track_id: mtId,
      title: row.title,
      artists: artists.map((a) => a.name),
      duration_seconds: Number(row.duration_seconds) || 0,
      isrc: row.isrc_code,
      linked_sources: linkedSources,
    }));

    for (const a of artists) {
      const key = cleanArtistName(a.name) || normalizeText(a.name);
      if (key) {
        seedArtistWeights.set(key, {
          name: a.name,
          weight: (seedArtistWeights.get(key)?.weight || 0) + 1,
        });
      }
    }
    if (row.genre_name && String(row.genre_name).toLowerCase() !== 'unclassified') {
      const gKey = normalizeText(row.genre_name);
      if (gKey) {
        seedGenreWeights.set(gKey, {
          name: String(row.genre_name),
          weight: (seedGenreWeights.get(gKey)?.weight || 0) + 1,
        });
      }
    }
  }

  return {
    playlistId,
    title: String(playlist.title || '').trim(),
    playlistType: String(playlist.playlist_type || 'Manual'),
    seedTrackIds,
    seedArtistWeights,
    seedGenreWeights,
    exclusionDescs,
  };
}

async function resolveSeedContext(seed, userId) {
  if (!seed) return null;

  const resolved = {
    master_track_id: seed.master_track_id,
    provider: seed.provider,
    external_id: seed.external_id,
    artist_name: seed.artist_name,
    title: seed.title,
    artists: [...(seed.artists || [])],
    genre_name: seed.genre_name,
    isrc: seed.isrc,
    duration_ms: seed.duration_ms || 0,
    linked_sources: [],
    is_private_upload: seed.provider === 'Local_Upload',
    _privateChecked: seed.provider === 'Local_Upload' || seed.master_track_id == null,
    hasTrackIdentity: Boolean(
      seed.master_track_id != null
      || (seed.provider && seed.external_id)
      || seed.isrc
      || (seed.title && (seed.artists?.length > 0 || seed.artist_name))
    ),
  };

  if (seed.artist_name && !resolved.artists.some((a) => normalizeText(a) === normalizeText(seed.artist_name))) {
    resolved.artists.unshift(seed.artist_name);
  }

  if (seed.master_track_id != null) {
    let rows = null;
    try {
      rows = await db.query(
        `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code,
                mt.status, mt.is_demo, mt.genre_id, g.genre_name,
                (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id,
                GROUP_CONCAT(DISTINCT CONCAT(a.artist_id, '::', a.name) SEPARATOR '||') AS artist_pairs,
                GROUP_CONCAT(DISTINCT CONCAT(ps.platform, '::', ps.external_track_id) SEPARATOR '||') AS platform_source_pairs
         FROM Master_Tracks mt
         LEFT JOIN Genres g ON g.genre_id = mt.genre_id
         LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
         LEFT JOIN Artists a ON a.artist_id = ta.artist_id
         LEFT JOIN Platform_Sources ps
           ON ps.master_track_id = mt.master_track_id
           AND ps.is_available = TRUE
           AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
         WHERE mt.master_track_id = ?
         GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code,
                  mt.status, mt.is_demo, mt.genre_id, g.genre_name
         LIMIT 1`,
        [seed.master_track_id]
      );
    } catch {
      // Fail closed: if private-upload ownership cannot be verified, do not enrich seed or send externally
      resolved.is_private_upload = true;
      resolved._privateChecked = true;
      return resolved;
    }

    resolved._privateChecked = true;
    const row = rows?.[0];
    if (row) {
      if (row.local_upload_owner_id != null) {
        resolved.is_private_upload = true;
        if (!userId || Number(row.local_upload_owner_id) !== Number(userId)) {
          const err = new Error('Seed track not found');
          err.statusCode = 404;
          throw err;
        }
      }
      if (row.status === 'Active' && !Boolean(row.is_demo)) {
        if (!resolved.title && row.title) resolved.title = String(row.title);
        if (!resolved.duration_ms && Number(row.duration_seconds) > 0) {
          resolved.duration_ms = Number(row.duration_seconds) * 1000;
        }
        if (!resolved.isrc && row.isrc_code) resolved.isrc = normalizeIsrc(row.isrc_code) || null;
        if (!resolved.genre_name && row.genre_name && String(row.genre_name).toLowerCase() !== 'unclassified') {
          resolved.genre_name = String(row.genre_name);
        }
        const dbArtists = parseArtistPairs(row.artist_pairs).map((a) => a.name);
        if (dbArtists.length > 0 && resolved.artists.length === 0) {
          resolved.artists = dbArtists;
        }
        if (!resolved.artist_name && dbArtists.length > 0) {
          resolved.artist_name = dbArtists[0];
        }
        resolved.linked_sources = parsePlatformSourcePairs(row.platform_source_pairs);
      }
    }
  }

  return resolved;
}

async function enrichExcludeDescriptors(excludeList) {
  const baseDescs = excludeList.map((entry) => normalizeTrackDescriptor(entry));
  const mtIds = [...new Set(
    excludeList
      .map((entry) => entry.master_track_id)
      .filter((id) => Number.isInteger(id) && id > 0)
  )].slice(0, 100);

  if (mtIds.length === 0) return baseDescs;

  const placeholders = mtIds.map(() => '?').join(', ');
  const rows = await db.query(
    `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code,
            GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
            GROUP_CONCAT(DISTINCT CONCAT(ps.platform, '::', ps.external_track_id) SEPARATOR '||') AS platform_source_pairs
     FROM Master_Tracks mt
     LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
     LEFT JOIN Artists a ON a.artist_id = ta.artist_id
     LEFT JOIN Platform_Sources ps
       ON ps.master_track_id = mt.master_track_id
       AND ps.is_available = TRUE
       AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
     WHERE mt.master_track_id IN (${placeholders})
       AND mt.status = 'Active'
       AND mt.is_demo = FALSE
       AND NOT EXISTS (
         SELECT 1 FROM Local_Uploads lu
         WHERE lu.master_track_id = mt.master_track_id
       )
     GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code`,
    mtIds
  ).catch(() => []);

  const byId = new Map();
  for (const row of rows || []) {
    byId.set(Number(row.master_track_id), row);
  }

  return excludeList.map((entry, idx) => {
    const dbRow = entry.master_track_id ? byId.get(entry.master_track_id) : null;
    if (!dbRow) return baseDescs[idx];
    return normalizeTrackDescriptor({
      master_track_id: entry.master_track_id,
      provider: entry.provider,
      external_id: entry.external_id,
      isrc: entry.isrc || dbRow.isrc_code,
      title: entry.title || dbRow.title,
      artists: entry.artists?.length > 0 ? entry.artists : dbRow.artists,
      duration_ms: entry.duration_ms || (Number(dbRow.duration_seconds) || 0) * 1000,
      linked_sources: parsePlatformSourcePairs(dbRow.platform_source_pairs),
    });
  });
}

async function fetchCoOccurrenceScores(seedTrackIds, userId) {
  const uniqueSeeds = [...new Set(seedTrackIds.filter((id) => Number.isInteger(id) && id > 0))].slice(0, 20);
  if (uniqueSeeds.length === 0) return new Map();

  const seedPlaceholders = uniqueSeeds.map(() => '?').join(', ');
  const safeUid = userId != null ? Number(userId) : 0;

  const [playlistCoRows, likedCoRows] = await Promise.all([
    db.query(
      `SELECT pt2.master_track_id, COUNT(DISTINCT pt2.playlist_id) AS co_count
       FROM Playlist_Tracks pt1
       INNER JOIN Playlists p ON p.playlist_id = pt1.playlist_id
       LEFT JOIN Playlist_Collaborators pc
         ON pc.playlist_id = p.playlist_id AND pc.user_id = ?
       INNER JOIN Playlist_Tracks pt2
         ON pt2.playlist_id = pt1.playlist_id
         AND pt2.master_track_id NOT IN (${seedPlaceholders})
       INNER JOIN Master_Tracks mt ON mt.master_track_id = pt2.master_track_id
       WHERE pt1.master_track_id IN (${seedPlaceholders})
         AND (p.is_public = TRUE OR p.owner_id = ? OR pc.user_id IS NOT NULL)
         AND mt.status = 'Active'
         AND mt.is_demo = FALSE
         AND NOT EXISTS (
           SELECT 1 FROM Local_Uploads lu
           WHERE lu.master_track_id = mt.master_track_id
         )
       GROUP BY pt2.master_track_id
       ORDER BY co_count DESC
       LIMIT 40`,
      [safeUid, ...uniqueSeeds, ...uniqueSeeds, safeUid]
    ).catch(() => []),
    db.query(
      `SELECT ult2.master_track_id, COUNT(DISTINCT ult2.user_id) AS co_count
       FROM User_Liked_Tracks ult1
       INNER JOIN User_Liked_Tracks ult2
         ON ult2.user_id = ult1.user_id
         AND ult2.master_track_id NOT IN (${seedPlaceholders})
       INNER JOIN Master_Tracks mt ON mt.master_track_id = ult2.master_track_id
       WHERE ult1.master_track_id IN (${seedPlaceholders})
         AND ult1.user_id = ?
         AND mt.status = 'Active'
         AND mt.is_demo = FALSE
         AND NOT EXISTS (
           SELECT 1 FROM Local_Uploads lu
           WHERE lu.master_track_id = mt.master_track_id
         )
       GROUP BY ult2.master_track_id
       ORDER BY co_count DESC
       LIMIT 40`,
      [...uniqueSeeds, ...uniqueSeeds, safeUid]
    ).catch(() => []),
  ]);

  const scores = new Map();
  for (const row of playlistCoRows || []) {
    const id = Number(row.master_track_id);
    const cnt = Number(row.co_count) || 0;
    if (Number.isInteger(id) && id > 0 && cnt > 0) {
      scores.set(id, (scores.get(id) || 0) + cnt * 1.4);
    }
  }
  for (const row of likedCoRows || []) {
    const id = Number(row.master_track_id);
    const cnt = Number(row.co_count) || 0;
    if (Number.isInteger(id) && id > 0 && cnt > 0) {
      scores.set(id, (scores.get(id) || 0) + cnt * 1.1);
    }
  }
  return scores;
}

function recordViewerExposure(userId, contextKey, chosenEntries) {
  if (userId == null) return;
  const exposureCache = getViewerExposureCache(userId);
  if (!exposureCache) return;
  const now = Date.now();
  for (const entry of chosenEntries) {
    const t = entry.track;
    const key = t._kind === 'local'
      ? `mt:${t.master_track_id}`
      : `${t.provider}:${t.external_id}`;
    const existing = exposureCache.get(key);
    if (existing && now - existing.lastSeenAt < RECENT_EXPOSURE_TTL_MS) {
      if (existing.lastContextKey !== contextKey) {
        exposureCache.put(key, {
          count: Math.min(existing.count + 1, 5),
          lastSeenAt: now,
          lastContextKey: contextKey,
        });
      }
    } else {
      exposureCache.put(key, {
        count: 1,
        lastSeenAt: now,
        lastContextKey: contextKey,
      });
    }
  }
}

function getExposurePenalty(exposureCache, track, contextKey, now) {
  if (!exposureCache) return 0;
  const key = track._kind === 'local'
    ? `mt:${track.master_track_id}`
    : `${track.provider}:${track.external_id}`;
  const entry = exposureCache.get(key);
  if (!entry) return 0;
  const ageMs = now - entry.lastSeenAt;
  if (ageMs >= RECENT_EXPOSURE_TTL_MS) {
    exposureCache.delete(key);
    return 0;
  }
  if (entry.lastContextKey === contextKey) return 0;
  const decay = Math.max(0.2, 1 - ageMs / RECENT_EXPOSURE_TTL_MS);
  return Math.min(entry.count, 3) * 1.35 * decay;
}

function computeSeedScopeKeys({ surface, seedContext, topGenreNames = [] }) {
  if (surface === 'search') return [];
  if (seedContext?.is_private_upload || seedContext?.provider === 'Local_Upload') return [];

  const keys = [];
  if (surface === 'artist' && (seedContext?.artist_name || seedContext?.artists?.[0])) {
    const aKey = cleanArtistName(seedContext.artist_name || seedContext.artists[0])
      || normalizeText(seedContext.artist_name || seedContext.artists[0]);
    if (aKey) keys.push(`artist:${aKey}`);
  } else if ((surface === 'track' || surface === 'queue') && seedContext?.hasTrackIdentity) {
    const primaryArtist = seedContext.artist_name || seedContext.artists?.[0] || '';
    const aKey = cleanArtistName(primaryArtist) || normalizeText(primaryArtist);
    const idPart = seedContext.master_track_id != null
      ? `mt:${seedContext.master_track_id}`
      : (seedContext.provider && seedContext.external_id
        ? `${seedContext.provider}:${seedContext.external_id}`
        : (seedContext.isrc ? `isrc:${seedContext.isrc}` : `${aKey}:${normalizeText(seedContext.title || '')}`));
    if (idPart) keys.push(`track:${idPart}`);
  } else if (surface === 'home') {
    for (const g of topGenreNames.slice(0, 3)) {
      const ng = normalizeText(g);
      if (ng) keys.push(`home:${ng}`);
    }
  }
  return keys;
}

async function getContextualSuggestions({ userId = null, body = {} } = {}) {
  const validated = validateSuggestionsRequest(body);
  const { surface, seed, query, playlistId, exclude, limit, rotation, forceRefresh, page } = validated;

  // Always enforce playlist access & seed privacy BEFORE reading any context cache
  const [playlistContext, seedContext] = await Promise.all([
    resolvePlaylistContext(playlistId, userId),
    resolveSeedContext(seed, userId),
  ]);

  const contextKey = buildContextKey({ surface, seed, query, playlistId });
  const viewerKey = userId != null ? `u:${userId}` : 'anon';
  const contextCacheKey = `${viewerKey}|${contextKey}`;
  const contextCache = getContextScoreCache();

  let baseScored = null;
  let hasLocalCandidates = true;
  let catalogGenres = [];
  let catalogRelatedArtists = [];
  let profileKnownKeys = new Set();
  let profileKnownDescs = [];
  let profileTopGenreNames = [];
  let profileTopPublicArtists = [];

  if (!forceRefresh && contextCache) {
    const cached = contextCache.get(contextCacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      baseScored = cached.scored;
      hasLocalCandidates = cached.hasLocalCandidates;
      catalogGenres = cached.catalogGenres || [];
      catalogRelatedArtists = cached.catalogRelatedArtists || [];
      profileKnownKeys = cached.profileKnownKeys || new Set();
      profileKnownDescs = cached.profileKnownDescs || [];
      profileTopGenreNames = cached.profileTopGenreNames || [];
      profileTopPublicArtists = cached.profileTopPublicArtists || [];
    }
  }

  if (!baseScored) {
    const profile = await buildViewerProfile(userId, { bypassCache: forceRefresh, strictDb: true });
    const {
      candidateRows,
      knownKeys,
      knownDescs,
      artistAffinity,
      genreAffinity,
      trackScoreBias,
      preferredProviderEntry,
      signalTrackIds,
      topGenreNames,
      topPublicArtists,
    } = profile;

    profileKnownKeys = knownKeys;
    profileKnownDescs = knownDescs || [];
    profileTopGenreNames = topGenreNames || [];
    profileTopPublicArtists = topPublicArtists || [];

    // Collect seed track IDs for bounded co-occurrence query (NEVER using `exclude`!)
    const coOccurrenceSeedIds = [];
    if (seedContext?.master_track_id) coOccurrenceSeedIds.push(seedContext.master_track_id);
    if (playlistContext?.seedTrackIds?.length) coOccurrenceSeedIds.push(...playlistContext.seedTrackIds);
    if (coOccurrenceSeedIds.length === 0 && signalTrackIds.length > 0) {
      coOccurrenceSeedIds.push(...signalTrackIds.slice(0, 10));
    }

    const coOccurrenceScores = await fetchCoOccurrenceScores(coOccurrenceSeedIds, userId);

    // Fetch any co-occurring tracks not already present in base candidateRows (bounded, non-fatal)
    const candidateById = new Map();
    for (const row of candidateRows) {
      candidateById.set(Number(row.master_track_id), row);
    }
    const contextText = surface === 'search' ? query
      : (surface === 'artist' || surface === 'track' || surface === 'queue')
        ? seedContext?.artist_name || seedContext?.artists?.[0]
        : null;
    if (contextText && !seedContext?.is_private_upload) {
      const contextualRows = await fetchCandidatePool({ userId, searchText: contextText, limit: 24 });
      for (const row of contextualRows) candidateById.set(Number(row.master_track_id), row);
    }
    const missingCoIds = [...coOccurrenceScores.keys()]
      .filter((id) => !candidateById.has(id))
      .slice(0, 30);
    if (missingCoIds.length > 0) {
      const extraRows = await fetchCandidatePool({
        userId: userId || 0,
        signalTrackIds: missingCoIds,
        limit: 30,
      }).catch(() => []);
      for (const row of extraRows) {
        const id = Number(row.master_track_id);
        if (!candidateById.has(id)) candidateById.set(id, row);
      }
    }

    const allLocalRows = [...candidateById.values()];
    hasLocalCandidates = allLocalRows.length > 0;

    // Derive safe public catalog genre & related/co-occurring artist metadata for similarity expansion
    const seedArtistKeySet = new Set(
      (seedContext?.artists || [])
        .map((a) => cleanArtistName(a) || normalizeText(a))
        .filter(Boolean)
    );
    const derivedGenres = [];
    const derivedRelatedArtists = [];
    for (const row of allLocalRows) {
      const mtId = Number(row.master_track_id);
      const isCoOccurring = coOccurrenceScores.has(mtId);
      const rowArtists = String(row.artists || '').split(',').map((s) => s.trim()).filter(Boolean);
      const matchesSeedArtist = rowArtists.some((a) => seedArtistKeySet.has(cleanArtistName(a) || normalizeText(a)));
      if ((matchesSeedArtist || isCoOccurring) && row.genre_name && String(row.genre_name).toLowerCase() !== 'unclassified') {
        derivedGenres.push(String(row.genre_name));
      }
      if (isCoOccurring || matchesSeedArtist) {
        for (const a of rowArtists) {
          const k = cleanArtistName(a) || normalizeText(a);
          if (k && !seedArtistKeySet.has(k)) {
            derivedRelatedArtists.push(a);
          }
        }
      }
    }
    catalogGenres = [...new Set(derivedGenres)].slice(0, 4);
    catalogRelatedArtists = [...new Set(derivedRelatedArtists)].slice(0, 6);

    // Build candidate list from local catalog + STRICTLY SCOPED cached public discovery tracks
    // (NEVER flattening unrelated provider cache entries!)
    const seedScopeKeys = computeSeedScopeKeys({ surface, seedContext, topGenreNames: profileTopGenreNames });
    const scopedCachedLive = forceRefresh ? [] : getScopedCachedTracks({ seedScopeKeys });

    const formattedCandidates = [
      ...allLocalRows.map((row) => ({
        track: formatCandidateTrack(row),
        artistIds: typeof row.artist_ids === 'string' && row.artist_ids.trim()
          ? row.artist_ids.split(',').map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
          : [],
      })),
      ...scopedCachedLive.map((track) => ({
        track,
        artistIds: [],
      })),
    ];

    // Context seed feature maps
    const contextArtistWeights = new Map();
    const contextGenreWeights = new Map();

    if (seedContext) {
      for (const artist of seedContext.artists || []) {
        const key = cleanArtistName(artist) || normalizeText(artist);
        if (key) {
          contextArtistWeights.set(key, {
            name: artist,
            weight: (contextArtistWeights.get(key)?.weight || 0) + 3.0,
          });
        }
      }
      if (seedContext.genre_name && String(seedContext.genre_name).toLowerCase() !== 'unclassified') {
        const gKey = normalizeText(seedContext.genre_name);
        if (gKey) {
          contextGenreWeights.set(gKey, {
            name: seedContext.genre_name,
            weight: (contextGenreWeights.get(gKey)?.weight || 0) + 3.0,
          });
        }
      }
    }

    if (playlistContext) {
      for (const [k, v] of playlistContext.seedArtistWeights.entries()) {
        const existing = contextArtistWeights.get(k);
        contextArtistWeights.set(k, {
          name: existing?.name || v.name,
          weight: (existing?.weight || 0) + Math.min(v.weight, 4) * 1.4,
        });
      }
      for (const [k, v] of playlistContext.seedGenreWeights.entries()) {
        const existing = contextGenreWeights.get(k);
        contextGenreWeights.set(k, {
          name: existing?.name || v.name,
          weight: (existing?.weight || 0) + Math.min(v.weight, 4) * 1.2,
        });
      }
    }

    const normQuery = query ? normalizeText(query) : '';
    const exposureCache = getViewerExposureCache(userId);
    const now = Date.now();
    const isKnownTrack = (track, desc) =>
      identityKeysForTrack(track).some((k) => knownKeys.has(k))
      || (profileKnownDescs.length > 0 && isAliasedToAny(desc, profileKnownDescs));

    const scored = [];
    for (const { track, artistIds } of formattedCandidates) {
      let score = 0;
      const reasons = [];
      const desc = normalizeTrackDescriptor(track);

      const candCleanArtists = (track.artist_list || [])
        .map((a) => cleanArtistName(a) || normalizeText(a))
        .filter(Boolean);
      const candNormGenre = track.genre_name && String(track.genre_name).toLowerCase() !== 'unclassified'
        ? normalizeText(track.genre_name)
        : '';

      // 1. Surface & seed contextual affinity
      let matchedContextArtist = null;
      for (const aKey of candCleanArtists) {
        const hit = contextArtistWeights.get(aKey);
        if (hit && (!matchedContextArtist || hit.weight > matchedContextArtist.weight)) {
          matchedContextArtist = hit;
        }
      }
      if (matchedContextArtist) {
        const mult = surface === 'artist' ? 3.2 : (surface === 'track' || surface === 'queue' ? 2.4 : 1.8);
        score += Math.min(matchedContextArtist.weight, 6) * mult;
        if (surface === 'artist') {
          reasons.push({ kind: 'same_artist', label: `More from ${matchedContextArtist.name}` });
        } else if (surface === 'playlist' || surface === 'blend') {
          reasons.push({
            kind: surface === 'blend' ? 'blend_context' : 'playlist_context',
            label: `Matches ${matchedContextArtist.name} in this ${surface}`,
          });
        } else {
          reasons.push({ kind: 'seed_artist', label: `Because of ${matchedContextArtist.name}` });
        }
      }

      const matchedContextGenre = candNormGenre ? contextGenreWeights.get(candNormGenre) : null;
      if (matchedContextGenre) {
        const mult = surface === 'queue' || surface === 'track' ? 2.0 : (surface === 'playlist' || surface === 'blend' ? 1.8 : 1.4);
        score += Math.min(matchedContextGenre.weight, 5) * mult;
        reasons.push({
          kind: surface === 'queue' ? 'queue_continuity' : 'seed_genre',
          label: surface === 'queue'
            ? `Flows with your ${matchedContextGenre.name} queue`
            : `Matches ${matchedContextGenre.name} vibe`,
        });
      }

      // 2. Search surface lexical affinity
      if (normQuery) {
        const titleSim = tokenOverlapRatio(normQuery, track.title);
        const artistSim = tokenOverlapRatio(normQuery, track.artists);
        const genreSim = candNormGenre ? tokenOverlapRatio(normQuery, candNormGenre) : 0;
        const albumSim = track.album_title ? tokenOverlapRatio(normQuery, track.album_title) : 0;
        const exactSub =
          normalizeText(track.title).includes(normQuery)
          || normalizeText(track.artists).includes(normQuery)
          || (candNormGenre && candNormGenre.includes(normQuery));
        const lexical = Math.max(titleSim * 1.1, artistSim * 1.0, genreSim * 0.9, albumSim * 0.7) + (exactSub ? 0.5 : 0);
        if (lexical > 0.15) {
          score += lexical * (surface === 'search' ? 10.0 : 5.0);
          reasons.push({ kind: 'search_context', label: `Matches "${query}"` });
        }
      }

      // 3. Co-occurrence signal (bounded Playlist_Tracks & User_Liked_Tracks)
      const coScore = track.master_track_id != null ? (coOccurrenceScores.get(track.master_track_id) || 0) : 0;
      if (coScore > 0) {
        score += Math.min(Math.log2(coScore + 1) * 3.8, 11.0);
        reasons.push({ kind: 'co_occurrence', label: 'Frequently paired in playlists and likes' });
      }

      // 4. Queue duration continuity bonus
      if (surface === 'queue' && seedContext?.duration_ms > 0 && track.duration_ms > 0) {
        const diffSec = Math.abs(seedContext.duration_ms - track.duration_ms) / 1000;
        if (diffSec <= 45) {
          score += 1.0;
          if (!reasons.some((r) => r.kind === 'queue_continuity')) {
            reasons.push({ kind: 'queue_continuity', label: 'Smooth pacing for your queue' });
          }
        }
      }

      // 5. Viewer taste profile affinity (artist, genre, provider)
      let bestArtistAff = null;
      for (const aId of artistIds) {
        const aff = artistAffinity.get(aId);
        if (aff && aff.score > 0 && (!bestArtistAff || aff.score > bestArtistAff.score)) {
          bestArtistAff = aff;
        }
      }
      if (bestArtistAff) {
        score += bestArtistAff.score * (surface === 'home' || surface === 'library' ? 1.25 : 0.75);
        reasons.push({
          kind: bestArtistAff.followed ? 'followed_artist' : 'artist_affinity',
          label: bestArtistAff.followed
            ? `Because you follow ${bestArtistAff.name}`
            : `Because you listen to ${bestArtistAff.name}`,
        });
      }

      const gAff = track.genre_id != null ? genreAffinity.get(track.genre_id) : null;
      if (gAff && gAff.score > 0 && gAff.name) {
        score += gAff.score * (surface === 'home' || surface === 'library' ? 0.9 : 0.55);
        reasons.push({ kind: 'genre_affinity', label: `Matches your ${gAff.name} listening` });
      }

      // 6. Novelty boost for unheard/unsaved tracks
      const known = isKnownTrack(track, desc);
      if (!known) {
        const noveltyBonus = surface === 'queue' ? 8 : (surface === 'library' || surface === 'home' ? 5 : 4);
        score += noveltyBonus;
        if (surface === 'library') {
          reasons.push({ kind: 'library_complement', label: 'Fresh pick to complement your library' });
        } else if (reasons.length < 2) {
          reasons.push({ kind: 'novel_discovery', label: 'Fresh pick you have not played yet' });
        }
      } else {
        score -= surface === 'queue' ? 6 : 3;
      }

      // 7. Playback feedback skip penalty & completion boost
      const bias = track.master_track_id != null ? trackScoreBias.get(track.master_track_id) : null;
      let heavilySkipped = false;
      if (bias) {
        score += bias.positive * 0.45;
        score -= bias.penalty * 2.2;
        if (bias.penalty >= 2.0 && bias.penalty > bias.positive) {
          heavilySkipped = true;
        }
      }

      // 8. Preferred provider & blend multi-platform lift
      if (preferredProviderEntry && track.available_platforms.includes(preferredProviderEntry[0])) {
        score += 0.6;
      }
      if (surface === 'blend' && track.available_sources > 1) {
        score += 0.8;
      }

      // 9. Catalog popularity tie-breaker
      score += Math.log10(Math.max(1, (track.total_plays || 0) + 1)) * 0.35;

      // 10. Bounded per-viewer recent-exposure penalty (from prior contexts; authenticated only)
      score -= getExposurePenalty(exposureCache, track, contextKey, now);

      if (reasons.length === 0) {
        reasons.push({ kind: 'catalog_popular', label: 'Popular in OmniStream catalog' });
      }

      const uniqueReasons = [];
      const seenKinds = new Set();
      for (const r of reasons) {
        if (!seenKinds.has(r.kind)) {
          seenKinds.add(r.kind);
          uniqueReasons.push(r);
        }
        if (uniqueReasons.length >= 2) break;
      }

      let origin = 'profile_discovery';
      let relation = 'profile_match';
      if (track._kind === 'live') {
        origin = matchedContextArtist ? 'external_artist_catalog' : 'external_similar';
        relation = matchedContextArtist
          ? 'same_artist'
          : (surface === 'artist' ? 'similar_artist' : (surface === 'track' || surface === 'queue' ? 'similar_track' : 'genre_match'));
      } else if (coScore > 0) {
        origin = 'co_occurrence';
        relation = 'co_occurrence';
      } else if (matchedContextArtist) {
        origin = 'catalog_artist';
        relation = 'same_artist';
      } else if (matchedContextGenre) {
        origin = 'catalog_similar';
        relation = surface === 'artist'
          ? 'similar_artist'
          : ((surface === 'track' || surface === 'queue') ? 'similar_track' : 'genre_match');
      } else if (gAff && gAff.score > 0) {
        origin = 'catalog_similar';
        relation = 'genre_match';
      }

      scored.push({
        track,
        score,
        known,
        reasons: uniqueReasons,
        heavilySkipped,
        origin,
        relation,
        isFamiliarFallback: false,
        _aliasDesc: desc,
      });
    }

    scored.sort(
      (a, b) =>
        b.score - a.score
        || (b.track.total_plays || 0) - (a.track.total_plays || 0)
        || (a.track.master_track_id || Number.MAX_SAFE_INTEGER) - (b.track.master_track_id || Number.MAX_SAFE_INTEGER)
        || String(a.track.external_id || '').localeCompare(String(b.track.external_id || ''))
    );

    baseScored = scored;
    if (!forceRefresh && contextCache) {
      contextCache.put(contextCacheKey, {
        scored: baseScored,
        hasLocalCandidates,
        catalogGenres,
        catalogRelatedArtists,
        profileKnownKeys,
        profileKnownDescs,
        profileTopGenreNames,
        profileTopPublicArtists,
        expiresAt: Date.now() + RESPONSE_CACHE_TTL_MS,
      });
    }
  }

  // Build hard alias exclusion descriptors (filter-only: exclude + playlist tracks + seed track identity + per-viewer ring on forceRefresh)
  const excludeDescs = await enrichExcludeDescriptors(exclude);
  const hardExclusions = [...excludeDescs];
  if (playlistContext?.exclusionDescs?.length) {
    hardExclusions.push(...playlistContext.exclusionDescs);
  }
  if (seedContext?.hasTrackIdentity) {
    hardExclusions.push(normalizeTrackDescriptor(seedContext));
  }
  if (forceRefresh && userId != null) {
    hardExclusions.push(...getRecentServedDescs(userId, surface, contextKey));
  }

  const localNonExcluded = baseScored.filter((entry) => !isAliasedToAny(entry._aliasDesc, hardExclusions));
  const localUnseenCount = localNonExcluded.filter((entry) => !entry.heavilySkipped && !entry.known).length;

  // Determine whether bounded external similarity discovery should run
  const isSearchSurface = surface === 'search';
  const isPrivateSeedFlag = Boolean(seedContext?.is_private_upload || seed?.provider === 'Local_Upload');
  const needsExternalFallback = !forceRefresh
    && (surface === 'artist' || surface === 'track' || surface === 'queue')
    && localUnseenCount < Math.min(limit, 4);
  const shouldInvokeExternal = !isSearchSurface && !isPrivateSeedFlag && (forceRefresh || needsExternalFallback);

  let externalEntries = [];
  let externalHasMore = false;
  let discoveryProviders = null;

  if (isSearchSurface) {
    discoveryProviders = makeAllProvidersReport(
      'skipped_not_needed',
      'Live external fanout is disabled on search surface.',
      page
    );
  } else if (isPrivateSeedFlag) {
    discoveryProviders = makeAllProvidersReport(
      'skipped_private_seed',
      'Private upload seeds are never sent to external providers.',
      page
    );
  } else if (shouldInvokeExternal) {
    let extResult;
    if (surface === 'artist' && seedContext) {
      extResult = await discoverSimilarForArtist(seedContext, {
        page,
        limit,
        userId,
        catalogGenres,
        catalogRelatedArtists,
        allowLive: true,
      });
    } else if ((surface === 'track' || (surface === 'queue' && seedContext?.hasTrackIdentity)) && seedContext) {
      extResult = await discoverSimilarForTrack(seedContext, {
        page,
        limit,
        userId,
        catalogGenres,
        catalogRelatedArtists,
        allowLive: true,
      });
    } else {
      const topGenres = [
        ...(seedContext?.genre_name ? [seedContext.genre_name] : []),
        ...catalogGenres,
        ...(playlistContext ? [...playlistContext.seedGenreWeights.values()].map((v) => v.name) : []),
        ...profileTopGenreNames,
      ];
      const topPublicArtists = [
        ...(seedContext?.artist_name ? [{ name: seedContext.artist_name }] : []),
        ...catalogRelatedArtists.map((name) => ({ name })),
        ...profileTopPublicArtists,
      ];
      const homeExt = await discoverForHomeRefresh({
        topGenres,
        topPublicArtists,
        page,
        limit,
        userId,
        allowLive: true,
      });
      extResult = {
        items: [...homeExt.novelItems, ...homeExt.artistPickItems],
        hasMore: homeExt.hasMore,
        providers: homeExt.providers,
      };
    }

    discoveryProviders = extResult.providers;
    externalHasMore = Boolean(extResult.hasMore);
    externalEntries = (extResult.items || []).map((entry) => ({
      track: entry.track,
      score: entry.score + 6.0,
      known: false,
      reasons: entry.reasons,
      heavilySkipped: false,
      origin: entry.origin,
      relation: entry.relation,
      isFamiliarFallback: false,
      _aliasDesc: entry._aliasDesc || normalizeTrackDescriptor(entry.track),
    }));
  } else {
    discoveryProviders = makeAllProvidersReport(
      'skipped_not_needed',
      'Local and cached candidates satisfied request without live provider fanout.',
      page
    );
  }

  // Merge local + external candidates and run bounded older-history check on forceRefresh or external discovery
  const combinedCandidates = [...baseScored, ...externalEntries];
  let allKnownDescs = [...profileKnownDescs];
  if (userId != null && (forceRefresh || externalEntries.length > 0)) {
    const olderDescs = await fetchOlderHistoryKnownDescriptors(
      userId,
      combinedCandidates.map((c) => c.track)
    );
    if (olderDescs.length > 0) {
      allKnownDescs = [...allKnownDescs, ...olderDescs];
    }
  }

  const annotatedCandidates = combinedCandidates.map((entry) => {
    const known = entry.known
      || identityKeysForTrack(entry.track).some((k) => profileKnownKeys.has(k))
      || (allKnownDescs.length > 0 && isAliasedToAny(entry._aliasDesc, allKnownDescs));
    return { ...entry, known };
  });

  // Sort combined pool deterministically so external unseen items integrate smoothly
  annotatedCandidates.sort(
    (a, b) =>
      b.score - a.score
      || (b.track.total_plays || 0) - (a.track.total_plays || 0)
      || (a.track.master_track_id || Number.MAX_SAFE_INTEGER) - (b.track.master_track_id || Number.MAX_SAFE_INTEGER)
      || String(a.track.external_id || '').localeCompare(String(b.track.external_id || ''))
  );

  // Filter exclusions BEFORE slicing to limit
  const filtered = annotatedCandidates.filter((entry) => !isAliasedToAny(entry._aliasDesc, hardExclusions));
  const nonSkipped = filtered.filter((entry) => !entry.heavilySkipped);
  const eligible = nonSkipped.length > 0 ? nonSkipped : filtered;

  const seedArtistKey = seedContext?.artist_name
    ? primaryArtistKeyOf({ primary_artist_name: seedContext.artist_name })
    : (seedContext?.artists?.[0] ? primaryArtistKeyOf({ primary_artist_name: seedContext.artists[0] }) : null);

  const selection = {
    limit,
    maxPerArtist: MAX_PER_ARTIST_PER_SHELF,
    seedArtistKey,
    surface,
    rotation,
  };

  let chosen = [];
  let fallbackUsed = false;

  if (surface === 'queue') {
    const discoveries = rotateCloseCandidates(eligible.filter((entry) => !entry.known), contextKey, rotation);
    chosen = selectDiverseSuggestions(discoveries, selection);
    if (chosen.length < limit) {
      const chosenDescriptors = chosen.map((entry) => entry._aliasDesc);
      const familiar = eligible
        .filter((entry) => entry.known && !isAliasedToAny(entry._aliasDesc, chosenDescriptors))
        .map((entry) => ({
          ...entry,
          origin: 'familiar_fallback',
          relation: 'familiar_fallback',
          isFamiliarFallback: true,
          reasons: [{ kind: 'familiar_fallback', label: 'Familiar pick from your listening' }],
        }));
      const pickedFallback = selectDiverseSuggestions(rotateCloseCandidates(familiar, contextKey, rotation), {
        ...selection,
        limit: limit - chosen.length,
      });
      if (pickedFallback.length > 0) {
        fallbackUsed = true;
        chosen.push(...pickedFallback);
      }
    }
  } else if (forceRefresh) {
    // Explicit refresh strictly returns genuinely unseen non-excluded items in novel slots
    const unseenEligible = eligible.filter((entry) => !entry.known);
    chosen = selectDiverseSuggestions(rotateCloseCandidates(unseenEligible, contextKey, rotation), selection);
  } else {
    chosen = selectDiverseSuggestions(rotateCloseCandidates(eligible, contextKey, rotation), selection);
  }

  if (userId != null && chosen.length > 0) {
    if (rotation === 0 && !forceRefresh) {
      recordViewerExposure(userId, contextKey, chosen);
    }
    const nonFallbackTracks = chosen.filter((e) => !e.isFamiliarFallback).map((e) => e.track);
    if (nonFallbackTracks.length > 0) {
      recordRecentServedBatch(userId, surface, contextKey, nonFallbackTracks);
    }
  }

  const wireItems = chosen.map((entry) => ({
    track: toSuggestionWireTrack(entry.track),
    reasons: entry.reasons.map((r) => ({ kind: r.kind, label: r.label })),
    is_discovery: !entry.isFamiliarFallback && !entry.known,
    origin: entry.origin,
    relation: entry.relation,
    is_familiar_fallback: Boolean(entry.isFamiliarFallback),
  }));

  const newCount = wireItems.filter((item) => !item.is_familiar_fallback && (forceRefresh ? item.is_discovery : true)).length;
  const hasMore = externalHasMore || eligible.filter((e) => !e.known).length > chosen.filter((c) => !c.isFamiliarFallback).length;

  const refresh = buildRefreshMetadata({
    requested: Boolean(forceRefresh),
    newCount,
    totalReturned: wireItems.length,
    rotation,
    page,
    hasMore,
    fallbackUsed,
    providers: discoveryProviders,
  });

  const sourceStatus = shouldInvokeExternal
    ? buildCombinedSourceStatus(discoveryProviders, hasLocalCandidates)
    : defaultSourceStatus(hasLocalCandidates);

  return {
    items: wireItems,
    source_status: sourceStatus,
    context_key: contextKey,
    generated_at: new Date().toISOString(),
    refresh,
    result_mix: buildResultMix(wireItems),
  };
}

module.exports = {
  clampLimit,
  recencyDecay,
  getRecommendations,
  refreshHomeRecommendations,
  getContextualSuggestions,
};
