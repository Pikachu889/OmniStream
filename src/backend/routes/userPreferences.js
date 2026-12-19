const express = require('express');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { recordAuditLog } = require('../services/operationalSafety');

const router = express.Router();
router.use(requireAuth);

router.get('/me/artist-interests', async (req, res, next) => {
  try {
    const interests = await db.query(
      `SELECT artist.artist_id, artist.name, artist.image_url, interest.created_at
       FROM User_Artist_Interests interest
       INNER JOIN Artists artist ON artist.artist_id = interest.artist_id
       WHERE interest.user_id = ? ORDER BY artist.name ASC`,
      [req.user.user_id]
    );
    return res.json({ interests });
  } catch (error) {
    next(error);
  }
});

router.post('/me/artist-interests', async (req, res, next) => {
  let connection;
  try {
    const requestedIds = req.body?.artist_ids;
    if (!Array.isArray(requestedIds) || requestedIds.length > 20) {
      return res.status(400).json({ error: 'artist_ids must be an array of up to 20 artist IDs.' });
    }
    const artistIds = [...new Set(requestedIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    if (artistIds.length) {
      const placeholders = artistIds.map(() => '?').join(', ');
      const [artists] = await connection.execute(
        `SELECT artist_id FROM Artists WHERE artist_id IN (${placeholders})`,
        artistIds
      );
      const validIds = new Set(artists.map((artist) => Number(artist.artist_id)));
      if (artistIds.some((id) => !validIds.has(id))) {
        await connection.rollback();
        return res.status(400).json({ error: 'One or more selected artists were not found.' });
      }
      for (const artistId of artistIds) {
        await connection.execute(
          `INSERT IGNORE INTO User_Artist_Interests (user_id, artist_id) VALUES (?, ?)`,
          [req.user.user_id, artistId]
        );
      }
    }
    await connection.commit();
    await recordAuditLog({
      userId: req.user.user_id,
      action: 'artist_interests_added',
      resourceType: 'User_Artist_Interests',
      outcome: 'Success',
      detail: `Added ${artistIds.length} artist interest(s) with user consent`,
    });
    const interests = await db.query(
      `SELECT artist.artist_id, artist.name, artist.image_url
       FROM User_Artist_Interests interest
       INNER JOIN Artists artist ON artist.artist_id = interest.artist_id
       WHERE interest.user_id = ? ORDER BY artist.name ASC`,
      [req.user.user_id]
    );
    return res.status(201).json({ interests });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
