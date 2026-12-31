const express = require('express');
const db = require('../config/db');
const { optionalAuth } = require('../middleware/auth');
const { getSearchTrie } = require('../services/dsaRegistry');
const { escapeSqlLike, getLocalSearchSuggestions } = require('../services/searchService');

const router = express.Router();

function canSeeTrieMetadata(metadata, userId) {
  const ownerId = metadata?.local_upload_owner_id;
  if (ownerId == null) return true;
  return Boolean(userId) && Number(ownerId) === Number(userId);
}

function stripTrieMetadata(metadata = {}) {
  const { local_upload_owner_id, ...safe } = metadata;
  return safe;
}

router.get('/suggestions', optionalAuth, async (req, res, next) => {
  try {
    const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!rawQuery) {
      return res.json({ query: '', suggestions: [], did_you_mean: null });
    }
    if (rawQuery.length > 100) {
      return res.status(400).json({ error: 'Query length must not exceed 100 characters' });
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 8, 1), 20);
    const result = await getLocalSearchSuggestions({
      query: rawQuery,
      limit,
      userId: req.user?.user_id || 0,
    });
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/', optionalAuth, async (req, res, next) => {
  try {
    const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!rawQuery) {
      return res.json({ query: '', suggestions: [], results: [] });
    }
    if (rawQuery.length > 100) {
      return res.status(400).json({ error: 'Query length must not exceed 100 characters' });
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 25);
    const userId = req.user?.user_id || 0;
    const trie = await getSearchTrie();

    // 1. Trie prefix + fuzzy suggestions (deduplicated by master_track_id)
    const seenIds = new Set();
    const suggestions = [];
    for (const hit of trie.searchPrefix(rawQuery, limit * 2)) {
      const metadata = hit.metadata;
      const id = metadata && metadata.master_track_id;
      if (!canSeeTrieMetadata(metadata, userId)) continue;
      if (id != null && !seenIds.has(id)) {
        seenIds.add(id);
        suggestions.push({ ...stripTrieMetadata(metadata), distance: 0 });
      }
      if (suggestions.length >= limit) break;
    }

    if (suggestions.length < limit) {
      const fuzzyHits = trie.fuzzySearch(rawQuery, 2, limit * 2);
      for (const hit of fuzzyHits) {
        const metadata = hit.metadata;
        if (!canSeeTrieMetadata(metadata, userId)) continue;
        const id = metadata && metadata.master_track_id;
        if (id != null && !seenIds.has(id)) {
          seenIds.add(id);
          suggestions.push({ ...stripTrieMetadata(metadata), distance: hit.distance });
        }
        if (suggestions.length >= limit) break;
      }
    }

    // 2. Parameterized MySQL LIKE/FULLTEXT fallback for substring & artist matches
    // Correlated EXISTS preserves full co-artist credits in GROUP_CONCAT(DISTINCT a_all.name ...).
    const likePattern = `%${escapeSqlLike(rawQuery)}%`;
    const dbRows = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name,
              COALESCE(MAX(al.cover_art_url), MAX(mt.artwork_url)) AS cover_art_url,
              COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a_all.image_url END), MAX(a_all.image_url)) AS artist_image_url,
              GROUP_CONCAT(DISTINCT a_all.name ORDER BY a_all.name SEPARATOR ', ') AS artists
       FROM Master_Tracks mt
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Albums al ON al.album_id = mt.album_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a_all ON a_all.artist_id = ta.artist_id
       WHERE mt.status = 'Active'
         AND NOT EXISTS (
           SELECT 1 FROM Local_Uploads lu
           WHERE lu.master_track_id = mt.master_track_id AND lu.owner_id <> ?
         )
         AND EXISTS (
           SELECT 1
           FROM Master_Tracks mt_match
           LEFT JOIN Track_Artists ta_match ON ta_match.master_track_id = mt_match.master_track_id
           LEFT JOIN Artists a ON a.artist_id = ta_match.artist_id
           WHERE mt_match.master_track_id = mt.master_track_id
             AND (mt.title LIKE ? OR a.name LIKE ?)
         )
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name
       ORDER BY mt.total_plays DESC, mt.master_track_id ASC
       LIMIT ?`,
      [userId, likePattern, likePattern, limit]
    );

    return res.json({
      query: rawQuery,
      suggestions,
      results: dbRows,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
