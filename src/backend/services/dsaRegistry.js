const { LRUCache, TrieSearch } = require('../../dsa');
const db = require('../config/db');

const streamCache = new LRUCache(200);
const fallbackCache = new LRUCache(200);
const playbackSourcesCache = new LRUCache(200);
const FALLBACK_CACHE_TTL_MS = 5 * 60 * 1000;
const PLAYBACK_SOURCES_CACHE_TTL_MS = 5 * 60 * 1000;
const PLAYBACK_SOURCES_MISS_TTL_MS = 30 * 1000;
let searchTrie = new TrieSearch();
let trieLoaded = false;
let trieCatalogRows = [];

function getStreamCacheKey(trackId, preferredPlatform) {
  return `${trackId}:${preferredPlatform || 'ANY'}`;
}

function getStrictStreamCacheKey(trackId, platform, userScope = 'anon') {
  return `strict:${trackId}:${platform}:u:${userScope}`;
}

function getCachedFallback(key) {
  const entry = fallbackCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    fallbackCache.delete(key);
    return null;
  }
  return entry.value;
}

function putCachedFallback(key, value, ttlMs = FALLBACK_CACHE_TTL_MS) {
  const safeTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : FALLBACK_CACHE_TTL_MS;
  fallbackCache.put(key, {
    value,
    expiresAt: Date.now() + safeTtl,
  });
}

function invalidateTrackFallbackCache(trackId) {
  const prefix = `mt:${trackId}|`;
  const keysToDelete = [];
  for (const key of fallbackCache.map.keys()) {
    if (typeof key === 'string' && key.startsWith(prefix)) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    fallbackCache.delete(key);
  }
}

function getCachedPlaybackSources(key) {
  const entry = playbackSourcesCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    playbackSourcesCache.delete(key);
    return null;
  }
  return entry.value;
}

function putCachedPlaybackSources(key, value, ttlMs = PLAYBACK_SOURCES_CACHE_TTL_MS) {
  const safeTtl = Number(ttlMs);
  if (!Number.isFinite(safeTtl) || safeTtl <= 0) return;
  playbackSourcesCache.put(key, {
    value,
    expiresAt: Date.now() + safeTtl,
  });
}

function invalidateTrackPlaybackSourcesCache(trackId) {
  const needle = `mt:${trackId}|`;
  const keysToDelete = [];
  for (const key of playbackSourcesCache.map.keys()) {
    if (typeof key === 'string' && (key.startsWith(needle) || key.includes(needle))) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    playbackSourcesCache.delete(key);
  }
}

function invalidateTrackStreamCache(trackId) {
  const platforms = ['ANY', 'Spotify', 'YouTube', 'SoundCloud', 'Local_Upload'];
  for (const p of platforms) {
    streamCache.delete(getStreamCacheKey(trackId, p));
  }
  const strictPrefix = `strict:${trackId}:`;
  const strictKeys = [];
  for (const key of streamCache.map.keys()) {
    if (typeof key === 'string' && key.startsWith(strictPrefix)) {
      strictKeys.push(key);
    }
  }
  for (const key of strictKeys) {
    streamCache.delete(key);
  }
  invalidateTrackFallbackCache(trackId);
  invalidateTrackPlaybackSourcesCache(trackId);
}

function stripDiacriticsSimple(value) {
  if (!value || typeof value !== 'string') return '';
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

async function getSearchTrie(forceReload = false) {
  if (trieLoaded && !forceReload) {
    return searchTrie;
  }
  const freshTrie = new TrieSearch();
  const rows = await db.query(
    `SELECT mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name,
            MAX(al.title) AS album_title,
            COALESCE(MAX(al.cover_art_url), MAX(mt.artwork_url)) AS cover_art_url,
            GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
            MAX(lu.owner_id) AS local_upload_owner_id
     FROM Master_Tracks mt
     INNER JOIN Genres g ON g.genre_id = mt.genre_id
     LEFT JOIN Albums al ON al.album_id = mt.album_id
     LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
     LEFT JOIN Artists a ON a.artist_id = ta.artist_id
     LEFT JOIN Local_Uploads lu ON lu.master_track_id = mt.master_track_id
     WHERE mt.status = 'Active'
     GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name`
  );

  const catalogRows = [];
  for (const row of rows) {
    const meta = {
      master_track_id: row.master_track_id,
      title: row.title,
      duration_seconds: row.duration_seconds,
      genre_name: row.genre_name,
      artists: row.artists || '',
      album_title: row.album_title || null,
      cover_art_url: row.cover_art_url || null,
      match_type: 'track',
      ...(row.local_upload_owner_id != null ? { local_upload_owner_id: row.local_upload_owner_id } : {}),
    };
    catalogRows.push(meta);
    freshTrie.insert(row.title, meta);
    const foldedTitle = stripDiacriticsSimple(row.title);
    if (foldedTitle && foldedTitle.toLowerCase() !== String(row.title || '').toLowerCase()) {
      freshTrie.insert(foldedTitle, meta);
    }
    for (const word of row.title.split(/\s+/)) {
      if (word.length >= 3) {
        freshTrie.insert(word, meta);
        const foldedWord = stripDiacriticsSimple(word);
        if (foldedWord && foldedWord.toLowerCase() !== word.toLowerCase()) {
          freshTrie.insert(foldedWord, meta);
        }
      }
    }
  }

  searchTrie = freshTrie;
  trieCatalogRows = catalogRows;
  trieLoaded = true;
  return searchTrie;
}

async function getSearchCatalogRows(forceReload = false) {
  await getSearchTrie(forceReload);
  return trieCatalogRows;
}

function resetDsaRegistry() {
  streamCache.clear();
  fallbackCache.clear();
  playbackSourcesCache.clear();
  searchTrie = new TrieSearch();
  trieCatalogRows = [];
  trieLoaded = false;
}

function invalidateSearchTrie() {
  trieLoaded = false;
}

module.exports = {
  streamCache,
  fallbackCache,
  playbackSourcesCache,
  FALLBACK_CACHE_TTL_MS,
  PLAYBACK_SOURCES_CACHE_TTL_MS,
  PLAYBACK_SOURCES_MISS_TTL_MS,
  getStreamCacheKey,
  getStrictStreamCacheKey,
  getCachedFallback,
  putCachedFallback,
  invalidateTrackFallbackCache,
  getCachedPlaybackSources,
  putCachedPlaybackSources,
  invalidateTrackPlaybackSourcesCache,
  invalidateTrackStreamCache,
  getSearchTrie,
  getSearchCatalogRows,
  invalidateSearchTrie,
  resetDsaRegistry,
};
