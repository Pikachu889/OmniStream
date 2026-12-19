const { LRUCache, TrieSearch } = require('../../dsa');
const db = require('../config/db');

const streamCache = new LRUCache(200);
let searchTrie = new TrieSearch();
let trieLoaded = false;

function getStreamCacheKey(trackId, preferredPlatform) {
  return `${trackId}:${preferredPlatform || 'ANY'}`;
}

function invalidateTrackStreamCache(trackId) {
  const platforms = ['ANY', 'Spotify', 'YouTube', 'SoundCloud', 'Local_Upload'];
  for (const p of platforms) {
    streamCache.delete(getStreamCacheKey(trackId, p));
  }
}

async function getSearchTrie(forceReload = false) {
  if (trieLoaded && !forceReload) {
    return searchTrie;
  }
  const freshTrie = new TrieSearch();
  const rows = await db.query(
    `SELECT mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name,
            GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
            MAX(lu.owner_id) AS local_upload_owner_id
     FROM Master_Tracks mt
     INNER JOIN Genres g ON g.genre_id = mt.genre_id
     LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
     LEFT JOIN Artists a ON a.artist_id = ta.artist_id
     LEFT JOIN Local_Uploads lu ON lu.master_track_id = mt.master_track_id
     WHERE mt.status = 'Active'
     GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name`
  );

  for (const row of rows) {
    const meta = {
      master_track_id: row.master_track_id,
      title: row.title,
      duration_seconds: row.duration_seconds,
      genre_name: row.genre_name,
      artists: row.artists || '',
      match_type: 'track',
      ...(row.local_upload_owner_id != null ? { local_upload_owner_id: row.local_upload_owner_id } : {}),
    };
    freshTrie.insert(row.title, meta);
    for (const word of row.title.split(/\s+/)) {
      if (word.length >= 3) {
        freshTrie.insert(word, meta);
      }
    }
  }

  searchTrie = freshTrie;
  trieLoaded = true;
  return searchTrie;
}

function resetDsaRegistry() {
  streamCache.clear();
  searchTrie = new TrieSearch();
  trieLoaded = false;
}

function invalidateSearchTrie() {
  trieLoaded = false;
}

module.exports = {
  streamCache,
  getStreamCacheKey,
  invalidateTrackStreamCache,
  getSearchTrie,
  invalidateSearchTrie,
  resetDsaRegistry,
};
