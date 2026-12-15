const express = require('express');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
const PLATFORMS = new Set(['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload']);

router.post('/', requireAuth, async (req, res, next) => {
  try {
    const trackId = Number(req.body?.master_track_id);
    const source = String(req.body?.source_used || '');
    const duration = Math.min(Math.max(Number(req.body?.duration_listened_seconds) || 0, 0), 86400);
    if (!Number.isInteger(trackId) || trackId <= 0 || !PLATFORMS.has(source)) {
      return res.status(400).json({ error: 'Valid master_track_id and source_used are required' });
    }

    const rows = await db.query(
      `SELECT 1
       FROM Platform_Sources ps
       WHERE ps.master_track_id = ? AND ps.platform = ? AND ps.is_available = TRUE
         AND EXISTS (
           SELECT 1 FROM User_Saved_Tracks ust
           WHERE ust.user_id = ? AND ust.master_track_id = ps.master_track_id
           UNION ALL
           SELECT 1 FROM Playlist_Tracks pt
           INNER JOIN Playlists p ON p.playlist_id = pt.playlist_id
           LEFT JOIN Playlist_Collaborators pc
             ON pc.playlist_id = p.playlist_id AND pc.user_id = ?
           WHERE pt.master_track_id = ps.master_track_id
             AND (p.owner_id = ? OR pc.user_id IS NOT NULL)
         )
       LIMIT 1`,
      [trackId, source, req.user.user_id, req.user.user_id, req.user.user_id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Playable account track/source not found' });

    const result = await db.query(
      `INSERT INTO Listening_History (user_id, master_track_id, source_used, duration_listened_seconds)
       VALUES (?, ?, ?, ?)`,
      [req.user.user_id, trackId, source, duration]
    );
    await db.getPool().query('CALL sp_recalculate_taste_profile(?)', [req.user.user_id]);
    return res.status(201).json({ history_id: result.insertId, master_track_id: trackId });
  } catch (err) {
    next(err);
  }
});

router.get('/recent', requireAuth, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    const recent = await db.query(
      `SELECT lh.history_id, lh.master_track_id, lh.source_used, lh.played_at,
              lh.duration_listened_seconds, mt.title, mt.duration_seconds,
              g.genre_name,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
              COALESCE(MAX(al.cover_art_url), MAX(mt.artwork_url)) AS cover_art_url
       FROM Listening_History lh
       INNER JOIN Master_Tracks mt ON mt.master_track_id = lh.master_track_id
       LEFT JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       LEFT JOIN Albums al ON al.album_id = mt.album_id
       WHERE lh.user_id = ?
       GROUP BY lh.history_id, lh.master_track_id, lh.source_used, lh.played_at,
                lh.duration_listened_seconds, mt.title, mt.duration_seconds, g.genre_name
       ORDER BY lh.played_at DESC, lh.history_id DESC
       LIMIT ?`,
      [req.user.user_id, limit]
    );
    const statsRows = await db.query(
      `SELECT COUNT(*) AS total_plays,
              FLOOR(COALESCE(SUM(duration_listened_seconds), 0) / 60) AS total_minutes
       FROM Listening_History WHERE user_id = ?`,
      [req.user.user_id]
    );
    const genreRows = await db.query(
      `SELECT g.genre_name AS top_genre
       FROM Listening_History lh
       INNER JOIN Master_Tracks mt ON mt.master_track_id = lh.master_track_id
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       WHERE lh.user_id = ?
       GROUP BY g.genre_id, g.genre_name
       ORDER BY COUNT(*) DESC, SUM(lh.duration_listened_seconds) DESC, g.genre_name ASC
       LIMIT 1`,
      [req.user.user_id]
    );
    return res.json({
      tracks: recent,
      stats: { ...(statsRows[0] || { total_plays: 0, total_minutes: 0 }), top_genre: genreRows[0]?.top_genre || null },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
