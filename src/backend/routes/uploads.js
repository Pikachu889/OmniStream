const express = require('express');
const db = require('../config/db');
const { requireAuth, signToken, verifyToken, loadCurrentAccount, isActiveAccount } = require('../middleware/auth');
const { getSearchTrie } = require('../services/dsaRegistry');
const {
  getMaxUploadBytes,
  getUserQuotaBytes,
  isAllowedMimeType,
  writeMediaFile,
  deleteMediaFile,
  statMediaFile,
  openMediaReadStream,
} = require('../services/mediaStorage');

const { newMilestones } = require('../services/milestoneService');

const router = express.Router();

async function requireAuthOrStreamTicket(req, res, next) {
  const authHeader = req.headers.authorization || '';
  let user = null;
  if (authHeader.startsWith('Bearer ')) {
    const bearerUser = verifyToken(authHeader.slice(7).trim());
    if (bearerUser && !bearerUser.purpose) user = bearerUser;
  }

  if (!user && typeof req.query.ticket === 'string' && req.query.ticket.trim()) {
    const decoded = verifyToken(req.query.ticket.trim());
    const targetUploadId = Number(req.params.id);
    if (
      decoded &&
      decoded.purpose === 'media_stream' &&
      decoded.upload_id === targetUploadId
    ) {
      user = decoded;
    }
  }
  if (!user) return res.status(401).json({ error: 'Authentication or valid stream ticket required' });

  try {
    const account = await loadCurrentAccount(user.user_id);
    if (!account) return res.status(401).json({ error: 'Authentication required' });
    if (!isActiveAccount(account)) {
      return res.status(403).json({ error: `Account is ${account.account_status}` });
    }
    if (Number(user.auth_version || 0) !== Number(account.auth_version || 0)) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.user = { ...user, role: account.role, account_status: account.account_status };
    return next();
  } catch (error) {
    return next(error);
  }
}

router.get('/mine', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT lu.upload_id, lu.master_track_id, lu.source_id, lu.original_filename,
              lu.mime_type, lu.file_size_bytes, lu.created_at,
              mt.title, mt.duration_seconds, ps.stream_uri
       FROM Local_Uploads lu
       INNER JOIN Master_Tracks mt ON mt.master_track_id = lu.master_track_id
       INNER JOIN Platform_Sources ps ON ps.source_id = lu.source_id
       WHERE lu.owner_id = ?
       ORDER BY lu.created_at DESC`,
      [req.user.user_id]
    );
    const usedBytes = rows.reduce((sum, r) => sum + Number(r.file_size_bytes || 0), 0);
    return res.json({
      uploads: rows,
      used_bytes: usedBytes,
      quota_bytes: getUserQuotaBytes(),
    });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/',
  requireAuth,
  express.raw({ type: '*/*', limit: '26mb' }),
  async (req, res, next) => {
    const rightsConfirmed = String(req.headers['x-rights-confirmed'] || '').toLowerCase() === 'true';
    if (!rightsConfirmed) {
      return res.status(400).json({
        error: 'Rights confirmation is required before uploading audio',
      });
    }

    const mimeType = req.headers['content-type'] || '';
    if (!isAllowedMimeType(mimeType)) {
      return res.status(415).json({
        error: 'Unsupported audio file type. Allowed: mp3, ogg, wav, flac, m4a, aac',
      });
    }

    const buffer = req.body;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return res.status(400).json({ error: 'Empty audio file payload' });
    }

    const maxBytes = getMaxUploadBytes();
    if (buffer.length > maxBytes) {
      return res.status(413).json({
        error: `File exceeds maximum allowed size (${maxBytes} bytes)`,
      });
    }

    const rawTitle = String(req.headers['x-track-title'] || 'Untitled Upload').trim().slice(0, 255);
    const rawFilename = String(req.headers['x-original-filename'] || 'upload.audio').trim().slice(0, 255);
    const durationSec = Math.max(Math.round(Number(req.headers['x-duration-seconds']) || 1), 1);
    const genreId = Math.max(Number(req.headers['x-genre-id']) || 1, 1);
    const userId = req.user.user_id;

    let storedFile = null;
    let connection;
    try {
      const quotaRows = await db.query(
        `SELECT COALESCE(SUM(file_size_bytes), 0) AS used_bytes
         FROM Local_Uploads
         WHERE owner_id = ?`,
        [userId]
      );
      const usedBytes = Number(quotaRows[0]?.used_bytes || 0);
      const quotaBytes = getUserQuotaBytes();
      if (usedBytes + buffer.length > quotaBytes) {
        return res.status(413).json({
          error: `Upload exceeds user storage quota (${quotaBytes} bytes)`,
        });
      }

      storedFile = await writeMediaFile(buffer, mimeType);

      connection = await db.getPool().getConnection();
      await connection.beginTransaction();

      const [trackRes] = await connection.execute(
        `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, status, is_demo)
         VALUES (?, ?, ?, 'Active', FALSE)`,
        [genreId, rawTitle || 'Untitled Upload', durationSec]
      );
      const masterTrackId = trackRes.insertId;

      const [srcRes] = await connection.execute(
        `INSERT INTO Platform_Sources
           (master_track_id, platform, external_track_id, stream_uri, is_available)
         VALUES (?, 'Local_Upload', ?, ?, TRUE)`,
        [masterTrackId, storedFile.storageKey, `/api/uploads/pending/stream`]
      );
      const sourceId = srcRes.insertId;

      const [uploadRes] = await connection.execute(
        `INSERT INTO Local_Uploads
           (owner_id, master_track_id, source_id, storage_key, original_filename, mime_type, file_size_bytes, rights_confirmed)
         VALUES (?, ?, ?, ?, ?, ?, ?, TRUE)`,
        [
          userId,
          masterTrackId,
          sourceId,
          storedFile.storageKey,
          rawFilename,
          storedFile.mimeType,
          storedFile.sizeBytes,
        ]
      );
      const uploadId = uploadRes.insertId;
      const streamUri = `/api/uploads/${uploadId}/stream`;

      await connection.execute(
        `UPDATE Platform_Sources SET stream_uri = ? WHERE source_id = ?`,
        [streamUri, sourceId]
      );

      await connection.execute(
        `INSERT INTO Source_Provenance
           (source_id, master_track_id, provider, external_id, origin_type, imported_by_user_id)
         VALUES (?, ?, 'Local_Upload', ?, 'local_upload', ?)`,
        [sourceId, masterTrackId, storedFile.storageKey, userId]
      );

      await connection.execute(
        `INSERT IGNORE INTO User_Saved_Tracks (user_id, master_track_id) VALUES (?, ?)`,
        [userId, masterTrackId]
      );

      await connection.commit();
      connection.release();
      connection = null;
      getSearchTrie(true).catch(() => {});

      return res.status(201).json({
        upload_id: uploadId,
        master_track_id: masterTrackId,
        source_id: sourceId,
        title: rawTitle || 'Untitled Upload',
        duration_seconds: durationSec,
        stream_uri: streamUri,
        mime_type: storedFile.mimeType,
        file_size_bytes: storedFile.sizeBytes,
        new_milestones: await newMilestones(userId),
      });
    } catch (err) {
      if (connection) await connection.rollback().catch(() => {});
      if (storedFile) await deleteMediaFile(storedFile.storageKey).catch(() => {});
      next(err);
    } finally {
      if (connection) connection.release();
    }
  }
);

router.post('/:id/stream-ticket', requireAuth, async (req, res, next) => {
  try {
    const uploadId = Number(req.params.id);
    if (!Number.isInteger(uploadId) || uploadId <= 0) {
      return res.status(400).json({ error: 'Invalid upload id' });
    }
    const rows = await db.query(
      `SELECT upload_id, owner_id FROM Local_Uploads WHERE upload_id = ? LIMIT 1`,
      [uploadId]
    );
    const upload = rows[0];
    if (!upload) {
      return res.status(404).json({ error: 'Upload not found' });
    }
    if (upload.owner_id !== req.user.user_id) {
      return res.status(403).json({ error: 'Forbidden: you do not own this audio file' });
    }
    const ticket = signToken(
      {
        purpose: 'media_stream',
        upload_id: uploadId,
        user_id: req.user.user_id,
        auth_version: Number(req.user.auth_version || 0),
      },
      60
    );
    return res.json({ ticket, expires_in: 60 });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/stream', requireAuthOrStreamTicket, async (req, res, next) => {
  try {
    const uploadId = Number(req.params.id);
    if (!Number.isInteger(uploadId) || uploadId <= 0) {
      return res.status(400).json({ error: 'Invalid upload id' });
    }

    const rows = await db.query(
      `SELECT upload_id, owner_id, storage_key, mime_type, file_size_bytes
       FROM Local_Uploads
       WHERE upload_id = ?
       LIMIT 1`,
      [uploadId]
    );
    const upload = rows[0];
    if (!upload) {
      return res.status(404).json({ error: 'Upload not found' });
    }
    if (upload.owner_id !== req.user.user_id) {
      return res.status(403).json({ error: 'Forbidden: you do not own this audio file' });
    }

    let stats;
    try {
      stats = await statMediaFile(upload.storage_key);
    } catch {
      return res.status(404).json({ error: 'Audio file missing from storage' });
    }

    const totalSize = stats.size;
    const range = req.headers.range;

    if (range) {
      const match = range.match(/bytes=(\d*)-(\d*)/);
      if (!match) {
        return res.status(416).set('Content-Range', `bytes */${totalSize}`).end();
      }
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
      if (start >= totalSize || end < start) {
        return res.status(416).set('Content-Range', `bytes */${totalSize}`).end();
      }

      const stream = await openMediaReadStream(upload.storage_key, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': upload.mime_type,
      });
      return stream.pipe(res);
    }

    const stream = await openMediaReadStream(upload.storage_key);
    res.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': totalSize,
      'Content-Type': upload.mime_type,
    });
    return stream.pipe(res);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requireAuth, async (req, res, next) => {
  let connection;
  try {
    const uploadId = Number(req.params.id);
    if (!Number.isInteger(uploadId) || uploadId <= 0) {
      return res.status(400).json({ error: 'Invalid upload id' });
    }

    const rows = await db.query(
      `SELECT upload_id, owner_id, master_track_id, storage_key
       FROM Local_Uploads
       WHERE upload_id = ?
       LIMIT 1`,
      [uploadId]
    );
    const upload = rows[0];
    if (!upload) {
      return res.status(404).json({ error: 'Upload not found' });
    }
    if (upload.owner_id !== req.user.user_id) {
      return res.status(403).json({ error: 'Forbidden: you do not own this upload' });
    }

    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    await connection.execute(`DELETE FROM Master_Tracks WHERE master_track_id = ?`, [
      upload.master_track_id,
    ]);
    await connection.commit();

    await deleteMediaFile(upload.storage_key);
    getSearchTrie(true).catch(() => {});

    return res.json({ deleted: true, upload_id: uploadId });
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
