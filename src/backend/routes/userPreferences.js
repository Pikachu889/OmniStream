const express = require('express');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { recordAuditLog } = require('../services/operationalSafety');
const { requestEmailChange, confirmEmailChange } = require('../services/emailChange');
const {
  MAX_AVATAR_BYTES,
  detectAvatarMimeType,
  getStorageBackend,
  writeAvatarFile,
  deleteMediaFile,
  openMediaReadStream,
} = require('../services/mediaStorage');

const router = express.Router();
router.use(requireAuth);

async function deleteAvatarIfUnreferenced(storageKey) {
  if (!storageKey) return;
  const refs = await db.query(
    'SELECT COUNT(*) AS uses_count FROM Users WHERE avatar_storage_key = ?',
    [storageKey]
  );
  if (Number(refs[0]?.uses_count || 0) === 0) {
    const deleted = await deleteMediaFile(storageKey);
    if (!deleted && getStorageBackend() === 's3') throw new Error('Stored profile image could not be removed');
  }
}

router.get('/me/profile', async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT user_id, username, email, avatar_storage_key
       FROM Users WHERE user_id = ? LIMIT 1`,
      [req.user.user_id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Profile not found.' });
    const { user_id, username, email, avatar_storage_key } = rows[0];
    return res.json({
      profile: {
        user_id,
        username,
        email,
        avatar_url: avatar_storage_key ? '/api/users/me/avatar' : null,
      },
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/me/profile', async (req, res, next) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  if (!username || username.length > 50) {
    return res.status(400).json({ error: 'Display name must be between 1 and 50 characters.' });
  }
  try {
    await db.query('UPDATE Users SET username = ? WHERE user_id = ?', [username, req.user.user_id]);
    return res.json({ profile: { username } });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'That display name is already in use.' });
    }
    next(error);
  }
});

router.post('/me/email-change/request', async (req, res, next) => {
  try {
    const result = await requestEmailChange({
      userId: req.user.user_id,
      email: req.body?.email,
      currentPassword: req.body?.current_password,
      ip: req.ip,
    });
    return res.status(202).json(result);
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({
        error: error.message,
        ...(error.retryAfterSeconds ? { retry_after_seconds: error.retryAfterSeconds } : {}),
      });
    }
    next(error);
  }
});

router.post('/me/email-change/confirm', async (req, res, next) => {
  try {
    const result = await confirmEmailChange({
      userId: req.user.user_id,
      challengeId: req.body?.challenge_id,
      code: req.body?.code,
      ip: req.ip,
    });
    return res.json(result);
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({
        error: error.message,
        ...(error.retryAfterSeconds ? { retry_after_seconds: error.retryAfterSeconds } : {}),
      });
    }
    next(error);
  }
});

router.get('/me/avatar', async (req, res, next) => {
  try {
    const rows = await db.query(
      'SELECT avatar_storage_key, avatar_mime_type FROM Users WHERE user_id = ? LIMIT 1',
      [req.user.user_id]
    );
    const avatar = rows[0];
    if (!avatar?.avatar_storage_key || !avatar.avatar_mime_type) {
      return res.status(404).json({ error: 'Profile image not found.' });
    }
    const stream = await openMediaReadStream(avatar.avatar_storage_key);
    res.setHeader('Content-Type', avatar.avatar_mime_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    stream.on('error', next);
    return stream.pipe(res);
  } catch (error) {
    next(error);
  }
});

router.get('/:userId/avatar', async (req, res, next) => {
  const userId = Number(req.params.userId);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(400).json({ error: 'Invalid user id.' });
  }
  try {
    const rows = await db.query(
      `SELECT avatar_storage_key, avatar_mime_type
       FROM Users
       WHERE user_id = ? AND account_status = 'Active'
       LIMIT 1`,
      [userId]
    );
    const avatar = rows[0];
    if (!avatar?.avatar_storage_key || !avatar.avatar_mime_type) {
      return res.status(404).json({ error: 'Profile image not found.' });
    }
    const stream = await openMediaReadStream(avatar.avatar_storage_key);
    res.setHeader('Content-Type', avatar.avatar_mime_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    stream.on('error', next);
    return stream.pipe(res);
  } catch (error) {
    next(error);
  }
});

router.post('/me/avatar', express.raw({ type: '*/*', limit: MAX_AVATAR_BYTES }), async (req, res, next) => {
  const buffer = req.body;
  const mimeType = req.headers['content-type'] || '';
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return res.status(400).json({ error: 'Choose a JPEG, PNG, or WebP profile image.' });
  }
  if (buffer.length > MAX_AVATAR_BYTES) {
    return res.status(413).json({ error: 'Profile images must be 5 MB or smaller.' });
  }
  const detectedMimeType = detectAvatarMimeType(buffer, mimeType);
  if (!detectedMimeType) {
    return res.status(415).json({ error: 'Choose a valid JPEG, PNG, or WebP image.' });
  }

  let uploaded;
  let connection;
  try {
    uploaded = await writeAvatarFile(buffer, detectedMimeType, req.user.user_id);
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    const [users] = await connection.execute(
      'SELECT avatar_storage_key FROM Users WHERE user_id = ? FOR UPDATE',
      [req.user.user_id]
    );
    if (!users[0]) {
      await connection.rollback();
      await deleteAvatarIfUnreferenced(uploaded.storageKey);
      return res.status(404).json({ error: 'Profile not found.' });
    }
    const previousKey = users[0].avatar_storage_key;
    await connection.execute(
      `UPDATE Users SET avatar_storage_key = ?, avatar_mime_type = ?,
       avatar_url = '/api/users/me/avatar' WHERE user_id = ?`,
      [uploaded.storageKey, uploaded.mimeType, req.user.user_id]
    );
    await connection.commit();
    try {
      if (previousKey && previousKey !== uploaded.storageKey) await deleteAvatarIfUnreferenced(previousKey);
    } catch {
      console.warn('[avatar-cleanup-failed]');
    }
    return res.json({ avatar_url: '/api/users/me/avatar' });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    if (uploaded) {
      try {
        await deleteAvatarIfUnreferenced(uploaded.storageKey);
      } catch {
        console.warn('[avatar-cleanup-failed]');
      }
    }
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.delete('/me/avatar', async (req, res, next) => {
  let connection;
  try {
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    const [users] = await connection.execute(
      'SELECT avatar_storage_key FROM Users WHERE user_id = ? FOR UPDATE',
      [req.user.user_id]
    );
    if (!users[0]) {
      await connection.rollback();
      return res.status(404).json({ error: 'Profile not found.' });
    }
    const previousKey = users[0].avatar_storage_key;
    await connection.execute(
      `UPDATE Users SET avatar_storage_key = NULL, avatar_mime_type = NULL,
       avatar_url = NULL WHERE user_id = ?`,
      [req.user.user_id]
    );
    await connection.commit();
    try {
      if (previousKey) await deleteAvatarIfUnreferenced(previousKey);
    } catch {
      console.warn('[avatar-cleanup-failed]');
    }
    return res.json({ avatar_url: null });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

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
