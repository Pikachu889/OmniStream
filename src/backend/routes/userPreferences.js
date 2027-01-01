const express = require('express');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { privateResponse } = require('../services/listeningHistoryService');
const { recordAuditLog } = require('../services/operationalSafety');
const { requestEmailChange, confirmEmailChange } = require('../services/emailChange');
const { ADAPTERS } = require('../providers');
const { materializeProviderTrack } = require('../services/catalogMaterializer');
const {
  MAX_AVATAR_BYTES,
  detectAvatarMimeType,
  getStorageBackend,
  writeAvatarFile,
  deleteMediaFile,
  openMediaReadStream,
} = require('../services/mediaStorage');

const router = express.Router();
router.use(privateResponse);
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

function encodeLikesCursor(likedAt, masterTrackId) {
  const iso = likedAt instanceof Date ? likedAt.toISOString() : String(likedAt);
  return Buffer.from(
    JSON.stringify({ liked_at: iso, master_track_id: Number(masterTrackId) }),
    'utf8'
  ).toString('base64url');
}

function decodeLikesCursor(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const date = new Date(parsed.liked_at);
    const id = Number(parsed.master_track_id);
    if (Number.isNaN(date.getTime()) || !Number.isInteger(id) || id <= 0) return null;
    return { liked_at: date, master_track_id: id };
  } catch {
    return null;
  }
}

router.get('/me/likes', async (req, res, next) => {
  try {
    const userId = req.user.user_id;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    let cursor = null;
    if (req.query.cursor !== undefined && String(req.query.cursor).trim() !== '') {
      cursor = decodeLikesCursor(String(req.query.cursor));
      if (!cursor) {
        return res.status(400).json({ error: 'Invalid cursor parameter.' });
      }
    }

    const params = [userId, userId, userId];
    let cursorClause = '';
    if (cursor) {
      cursorClause = ' AND (ult.liked_at < ? OR (ult.liked_at = ? AND ult.master_track_id < ?))';
      params.push(cursor.liked_at, cursor.liked_at, cursor.master_track_id);
    }
    params.push(limit + 1);

    const rows = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.is_demo,
              g.genre_name, al.title AS album_title,
              COALESCE(al.cover_art_url, MAX(mt.artwork_url)) AS cover_art_url,
              COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.image_url END), MAX(a.image_url)) AS artist_image_url,
              COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.name END), MAX(a.name)) AS primary_artist_name,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
              COUNT(DISTINCT CASE WHEN ps.is_available = TRUE THEN ps.source_id END) AS available_sources,
              MAX(CASE WHEN lu_own.upload_id IS NOT NULL THEN 1 ELSE 0 END) AS is_local_upload,
              MAX(lu_own.upload_id) AS upload_id,
              ult.liked_at
       FROM User_Liked_Tracks ult
       INNER JOIN Master_Tracks mt ON mt.master_track_id = ult.master_track_id
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Albums al ON al.album_id = mt.album_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       LEFT JOIN Platform_Sources ps ON ps.master_track_id = mt.master_track_id
       LEFT JOIN Local_Uploads lu_own
         ON lu_own.master_track_id = mt.master_track_id AND lu_own.owner_id = ?
       WHERE ult.user_id = ?
         AND mt.status = 'Active'
         AND mt.is_demo = FALSE
         AND NOT EXISTS (
           SELECT 1 FROM Local_Uploads lu_other
           WHERE lu_other.master_track_id = mt.master_track_id AND lu_other.owner_id <> ?
         )${cursorClause}
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.is_demo,
                g.genre_name, al.title, al.cover_art_url, ult.liked_at
       ORDER BY ult.liked_at DESC, ult.master_track_id DESC
       LIMIT ?`,
      params
    );

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const tracks = pageRows.map((row) => ({
      ...row,
      is_local_upload: Boolean(Number(row.is_local_upload)),
      liked: true,
    }));
    const last = pageRows[pageRows.length - 1];
    const next_cursor = hasMore && last
      ? encodeLikesCursor(last.liked_at, last.master_track_id)
      : null;

    const countRows = await db.query(
      `SELECT COUNT(*) AS total_count
       FROM User_Liked_Tracks ult
       INNER JOIN Master_Tracks mt ON mt.master_track_id = ult.master_track_id
       WHERE ult.user_id = ?
         AND mt.status = 'Active'
         AND mt.is_demo = FALSE
         AND NOT EXISTS (
           SELECT 1 FROM Local_Uploads lu_other
           WHERE lu_other.master_track_id = mt.master_track_id AND lu_other.owner_id <> ?
         )`,
      [userId, userId]
    );
    const total_count = Number(countRows[0]?.total_count ?? tracks.length);

    return res.json({ tracks, next_cursor, total_count });
  } catch (error) {
    next(error);
  }
});

router.post('/me/likes/state', async (req, res, next) => {
  try {
    const requested = req.body?.tracks;
    if (!Array.isArray(requested) || requested.length > 100) {
      return res.status(400).json({ error: 'tracks must be an array of at most 100 entries.' });
    }
    if (!requested.length) {
      return res.json({ tracks: [] });
    }

    const userId = req.user.user_id;
    const normalized = requested.map((entry) => {
      const mtId = entry?.master_track_id != null ? Number(entry.master_track_id) : null;
      const validMtId = Number.isInteger(mtId) && mtId > 0 ? mtId : null;
      const provider = typeof entry?.provider === 'string' && ADAPTERS[entry.provider] ? entry.provider : null;
      const externalId = typeof entry?.external_id === 'string' && entry.external_id.trim()
        ? entry.external_id.trim().slice(0, 255)
        : null;
      return {
        master_track_id: validMtId,
        provider,
        external_id: externalId,
      };
    });

    // Resolve canonical master_track_id for live (provider, external_id) entries
    const livePairs = [];
    const seenPairs = new Set();
    for (const item of normalized) {
      if (item.master_track_id == null && item.provider && item.external_id) {
        const pairKey = `${item.provider}:${item.external_id}`;
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          livePairs.push({ provider: item.provider, external_id: item.external_id, pairKey });
        }
      }
    }

    const pairToMasterId = new Map();
    if (livePairs.length > 0) {
      const clauses = livePairs.map(() => '(ps.platform = ? AND ps.external_track_id = ?)').join(' OR ');
      const pairParams = livePairs.flatMap((p) => [p.provider, p.external_id]);
      const sourceRows = await db.query(
        `SELECT ps.platform, ps.external_track_id, ps.master_track_id
         FROM Platform_Sources ps
         INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
         WHERE mt.status = 'Active' AND mt.is_demo = FALSE AND (${clauses})`,
        pairParams
      );
      for (const row of sourceRows || []) {
        pairToMasterId.set(`${row.platform}:${row.external_track_id}`, Number(row.master_track_id));
      }
    }

    const candidateMasterIds = new Set();
    for (const item of normalized) {
      if (item.master_track_id != null) {
        candidateMasterIds.add(item.master_track_id);
      } else if (item.provider && item.external_id) {
        const resolved = pairToMasterId.get(`${item.provider}:${item.external_id}`);
        if (resolved != null) candidateMasterIds.add(resolved);
      }
    }

    const blockedUploadIds = new Set();
    const likedMasterIds = new Set();
    if (candidateMasterIds.size > 0) {
      const ids = [...candidateMasterIds];
      const placeholders = ids.map(() => '?').join(', ');
      const uploadRows = await db.query(
        `SELECT master_track_id, owner_id FROM Local_Uploads WHERE master_track_id IN (${placeholders})`,
        ids
      );
      for (const row of uploadRows || []) {
        if (Number(row.owner_id) !== Number(userId)) {
          blockedUploadIds.add(Number(row.master_track_id));
        }
      }

      const accessibleIds = ids.filter((id) => !blockedUploadIds.has(id));
      if (accessibleIds.length > 0) {
        const accPlaceholders = accessibleIds.map(() => '?').join(', ');
        const likedRows = await db.query(
          `SELECT ult.master_track_id
           FROM User_Liked_Tracks ult
           INNER JOIN Master_Tracks mt ON mt.master_track_id = ult.master_track_id
           WHERE ult.user_id = ?
             AND mt.status = 'Active'
             AND mt.is_demo = FALSE
             AND ult.master_track_id IN (${accPlaceholders})`,
          [userId, ...accessibleIds]
        );
        for (const row of likedRows || []) {
          likedMasterIds.add(Number(row.master_track_id));
        }
      }
    }

    const tracks = normalized.map((item) => {
      let resolvedMasterId = item.master_track_id;
      if (resolvedMasterId == null && item.provider && item.external_id) {
        resolvedMasterId = pairToMasterId.get(`${item.provider}:${item.external_id}`) ?? null;
      }
      if (resolvedMasterId != null && blockedUploadIds.has(resolvedMasterId)) {
        return {
          master_track_id: item.master_track_id,
          provider: item.provider,
          external_id: item.external_id,
          liked: false,
        };
      }
      return {
        master_track_id: resolvedMasterId,
        provider: item.provider,
        external_id: item.external_id,
        liked: resolvedMasterId != null && likedMasterIds.has(resolvedMasterId),
      };
    });

    return res.json({ tracks });
  } catch (error) {
    next(error);
  }
});

router.put('/me/likes', async (req, res, next) => {
  try {
    const body = req.body || {};
    if (typeof body.liked !== 'boolean') {
      return res.status(400).json({ error: 'liked must be a boolean.' });
    }
    const desiredLiked = body.liked;
    const userId = req.user.user_id;

    if (body.master_track_id !== undefined && body.master_track_id !== null) {
      const masterTrackId = Number(body.master_track_id);
      if (!Number.isInteger(masterTrackId) || masterTrackId <= 0) {
        return res.status(400).json({ error: 'master_track_id must be a positive integer.' });
      }

      const rows = await db.query(
        `SELECT mt.master_track_id, mt.status, mt.is_demo,
                (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id
         FROM Master_Tracks mt
         WHERE mt.master_track_id = ?
         LIMIT 1`,
        [masterTrackId]
      );
      const track = rows[0];
      if (!track) {
        return res.status(404).json({ error: 'Track not found.' });
      }
      if (track.local_upload_owner_id != null && Number(track.local_upload_owner_id) !== Number(userId)) {
        return res.status(403).json({ error: 'Forbidden: you cannot access another user\'s private upload.' });
      }
      if (track.status !== 'Active' || Boolean(track.is_demo)) {
        if (!desiredLiked) {
          await db.query(
            `DELETE FROM User_Liked_Tracks WHERE user_id = ? AND master_track_id = ?`,
            [userId, masterTrackId]
          );
          return res.json({ master_track_id: masterTrackId, liked: false });
        }
        return res.status(404).json({ error: 'Track is unavailable for liking.' });
      }

      if (desiredLiked) {
        await db.query(
          `INSERT IGNORE INTO User_Liked_Tracks (user_id, master_track_id) VALUES (?, ?)`,
          [userId, masterTrackId]
        );
      } else {
        await db.query(
          `DELETE FROM User_Liked_Tracks WHERE user_id = ? AND master_track_id = ?`,
          [userId, masterTrackId]
        );
      }
      return res.json({ master_track_id: masterTrackId, liked: desiredLiked });
    }

    const provider = typeof body.provider === 'string' ? body.provider : '';
    const externalId = typeof body.external_id === 'string' ? body.external_id.trim() : '';
    if (!ADAPTERS[provider] || !externalId || externalId.length > 255) {
      return res.status(400).json({ error: 'Provide either master_track_id or valid provider and external_id.' });
    }

    if (!desiredLiked) {
      // Exact DB lookup ONLY: never create tracks or hit remote providers when unliking.
      const rows = await db.query(
        `SELECT ps.master_track_id,
                (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = ps.master_track_id) AS local_upload_owner_id
         FROM Platform_Sources ps
         WHERE ps.platform = ? AND ps.external_track_id = ?
         LIMIT 1`,
        [provider, externalId]
      );
      const found = rows[0];
      if (!found) {
        return res.json({ master_track_id: null, liked: false });
      }
      if (found.local_upload_owner_id != null && Number(found.local_upload_owner_id) !== Number(userId)) {
        return res.status(403).json({ error: 'Forbidden: you cannot access another user\'s private upload.' });
      }
      const resolvedId = Number(found.master_track_id);
      await db.query(
        `DELETE FROM User_Liked_Tracks WHERE user_id = ? AND master_track_id = ?`,
        [userId, resolvedId]
      );
      return res.json({ master_track_id: resolvedId, liked: false });
    }

    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 255) {
      return res.status(400).json({ error: 'title is required when liking a live provider track.' });
    }

    const result = await materializeProviderTrack({
      userId,
      item: body,
      addToSavedTracks: false,
      recordImportEntry: false,
      requirePlayable: true,
      officialOnly: true,
      originType: 'live_search',
      onAfterTrackReady: async (conn, masterTrackId) => {
        const [uploadRows] = await conn.execute(
          `SELECT owner_id FROM Local_Uploads WHERE master_track_id = ? LIMIT 1`,
          [masterTrackId]
        );
        if (uploadRows.length && Number(uploadRows[0].owner_id) !== Number(userId)) {
          const err = new Error('Forbidden: you cannot access another user\'s private upload.');
          err.statusCode = 403;
          throw err;
        }
        await conn.execute(
          `INSERT IGNORE INTO User_Liked_Tracks (user_id, master_track_id) VALUES (?, ?)`,
          [userId, masterTrackId]
        );
      },
    });

    return res.json({ master_track_id: result.master_track_id, liked: true });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
