const express = require('express');
const db = require('../config/db');
const { getSearchTrie } = require('../services/dsaRegistry');

const router = express.Router();

router.get('/', async (req, res, next) => {
  try {
    const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!rawQuery) {
      return res.json({ query: '', suggestions: [], results: [] });
    }
    if (rawQuery.length > 100) {
      return res.status(400).json({ error: 'Query length must not exceed 100 characters' });
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 25);
    const trie = await getSearchTrie();

    // 1. Trie prefix + fuzzy suggestions (deduplicated by master_track_id)
    const seenIds = new Set();
    const suggestions = [];
    for (const hit of trie.searchPrefix(rawQuery, limit * 2)) {
      const id = hit.metadata && hit.metadata.master_track_id;
      if (id != null && !seenIds.has(id)) {
        seenIds.add(id);
        suggestions.push({ ...hit.metadata, distance: 0 });
      }
      if (suggestions.length >= limit) break;
    }

    if (suggestions.length < limit) {
      const fuzzyHits = trie.fuzzySearch(rawQuery, 2, limit * 2);
      for (const hit of fuzzyHits) {
        const id = hit.metadata && hit.metadata.master_track_id;
        if (id != null && !seenIds.has(id)) {
          seenIds.add(id);
          suggestions.push({ ...hit.metadata, distance: hit.distance });
        }
        if (suggestions.length >= limit) break;
      }
    }

    // 2. Parameterized MySQL LIKE/FULLTEXT fallback for substring & artist matches
    const likePattern = `%${rawQuery}%`;
    const dbRows = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists
       FROM Master_Tracks mt
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       WHERE mt.status = 'Active'
         AND (mt.title LIKE ? OR a.name LIKE ?)
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name
       ORDER BY mt.total_plays DESC, mt.master_track_id ASC
       LIMIT ?`,
      [likePattern, likePattern, limit]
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
