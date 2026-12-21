const express = require('express');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/requireAdmin');
const { getProviderStatusSummary } = require('../providers');
const { getStorageStatus, getUserQuotaBytes, deleteMediaFile } = require('../services/mediaStorage');
const { verifyPlatformSourceRow } = require('../services/playbackResolver');
const { getSearchTrie } = require('../services/dsaRegistry');

const router = express.Router();
const ACCOUNT_STATUSES = new Set(['Active', 'Restricted', 'Suspended']);
const REVIEW_ACTIONS = new Set(['merge', 'separate', 'dismiss']);
router.use(requireAuth, requireAdmin);

function sanitizeText(value) {
  return String(value || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/(access[_-]?token|refresh[_-]?token|password|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .slice(0, 400);
}

async function writeAudit(connection, userId, action, resourceType, resourceId, detail) {
  await connection.execute(
    `INSERT INTO Audit_Logs (user_id, action, resource_type, resource_id, outcome, detail)
     VALUES (?, ?, ?, ?, 'Success', ?)`,
    [userId, action, resourceType, String(resourceId), sanitizeText(detail)]
  );
}

async function ensureTrackArtists(connection, masterTrackId, artists) {
  const names = [...new Set((Array.isArray(artists) ? artists : [artists])
    .map((artist) => String(artist || '').trim().slice(0, 150)).filter(Boolean))];
  for (let index = 0; index < names.length; index += 1) {
    const [existing] = await connection.execute(
      `SELECT artist_id FROM Artists WHERE LOWER(name) = LOWER(?) LIMIT 1`,
      [names[index]]
    );
    let artistId = existing[0]?.artist_id;
    if (!artistId) {
      const [created] = await connection.execute(`INSERT INTO Artists (name) VALUES (?)`, [names[index]]);
      artistId = created.insertId;
    }
    await connection.execute(
      `INSERT IGNORE INTO Track_Artists (master_track_id, artist_id, role) VALUES (?, ?, ?)`,
      [masterTrackId, artistId, index === 0 ? 'Primary' : 'Featured']
    );
  }
}

router.get('/overview', async (req, res, next) => {
  try {
    const dbResult = await db.query('SELECT 1 AS ok');
    const [counts, imports, failures, uploads, abuse] = await Promise.all([
      db.query(`SELECT
        (SELECT COUNT(*) FROM Users) AS users,
        (SELECT COUNT(*) FROM Master_Tracks WHERE is_demo = FALSE) AS catalog_tracks,
        (SELECT COUNT(*) FROM Platform_Sources WHERE verification_status = 'Verified' AND is_available = TRUE) AS verified_sources,
        (SELECT COUNT(*) FROM Match_Review_Queue WHERE status = 'Pending') AS pending_reviews`),
      db.query(`SELECT j.job_id, j.platform, j.status, j.tracks_processed, j.updated_at, u.username
        FROM Import_Jobs j LEFT JOIN Users u ON u.user_id = j.user_id
        ORDER BY j.updated_at DESC LIMIT 10`),
      db.query(`SELECT platform, status, executed_at FROM Sync_Logs
        WHERE status <> 'Success' ORDER BY executed_at DESC LIMIT 10`),
      db.query(`SELECT COUNT(*) AS upload_count,
          COALESCE(SUM(file_size_bytes), 0) AS total_bytes
        FROM Local_Uploads`),
      db.query(`SELECT event_type, COUNT(*) AS event_count,
          COUNT(DISTINCT email_hash) AS account_count,
          COUNT(DISTINCT ip_hash) AS ip_count,
          MAX(created_at) AS last_seen
        FROM OTP_Abuse_Events WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
        GROUP BY event_type ORDER BY event_count DESC LIMIT 10`),
    ]);
    return res.json({
      database: { status: dbResult.length ? 'connected' : 'unknown' },
      storage: getStorageStatus(),
      providers: getProviderStatusSummary(),
      counts: counts[0] || {},
      upload_storage: { ...(uploads[0] || {}), per_user_quota_bytes: getUserQuotaBytes() },
      recent_imports: imports,
      recent_failures: failures.map((row) => ({
        platform: row.platform,
        status: row.status,
        executed_at: row.executed_at,
        summary: 'A provider operation reported a partial or failed result; sensitive details are withheld.',
      })),
      otp_abuse: abuse,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/users', async (req, res, next) => {
  try {
    const query = String(req.query.q || '').trim().slice(0, 80);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const like = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
    const users = await db.query(
      `SELECT user_id, username, email, role, account_status, email_verified, created_at
       FROM Users
       WHERE (? = '' OR username LIKE ? OR email LIKE ? OR CAST(user_id AS CHAR) = ?)
       ORDER BY created_at DESC LIMIT ?`,
      [query, like, like, query, limit]
    );
    return res.json({ users });
  } catch (error) {
    next(error);
  }
});

router.patch('/users/:userId/status', async (req, res, next) => {
  let connection;
  try {
    const userId = Number(req.params.userId);
    const status = String(req.body?.account_status || '');
    if (!Number.isInteger(userId) || userId <= 0 || !ACCOUNT_STATUSES.has(status)) {
      return res.status(400).json({ error: 'Provide a valid user ID and account status.' });
    }
    if (userId === req.adminUser.user_id && status !== 'Active') {
      return res.status(400).json({ error: 'You cannot deactivate your own administrator account.' });
    }
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    const [result] = await connection.execute(
      `UPDATE Users SET account_status = ? WHERE user_id = ?`,
      [status, userId]
    );
    if (!result.affectedRows) {
      await connection.rollback();
      return res.status(404).json({ error: 'User not found.' });
    }
    await writeAudit(connection, req.adminUser.user_id, 'admin_user_status_changed', 'Users', userId, `Set account status to ${status}`);
    await connection.commit();
    return res.json({ updated: true, user_id: userId, account_status: status });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.get('/catalog/sources', async (req, res, next) => {
  try {
    const view = ['unavailable', 'unverified', 'verified'].includes(req.query.status) ? req.query.status : 'all';
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const filter = view === 'unavailable'
      ? `WHERE ps.is_available = FALSE OR ps.verification_status = 'Unavailable'`
      : view === 'unverified'
        ? `WHERE ps.verification_status = 'Unverified'`
        : view === 'verified'
          ? `WHERE ps.verification_status = 'Verified'`
          : '';
    const sources = await db.query(
      `SELECT ps.source_id, ps.master_track_id, ps.platform, ps.external_track_id,
              ps.stream_uri AS canonical_url, ps.is_available, ps.verification_status,
              ps.last_verified_at, mt.title,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists
       FROM Platform_Sources ps
       INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       ${filter}
       GROUP BY ps.source_id, ps.master_track_id, ps.platform, ps.external_track_id,
                ps.stream_uri, ps.is_available, ps.verification_status, ps.last_verified_at, mt.title
       ORDER BY ps.is_available ASC, ps.last_verified_at ASC LIMIT ?`,
      [limit]
    );
    return res.json({ sources, status: view });
  } catch (error) {
    next(error);
  }
});

router.post('/catalog/sources/:sourceId/verify', async (req, res, next) => {
  let connection;
  try {
    const sourceId = Number(req.params.sourceId);
    if (!Number.isInteger(sourceId) || sourceId <= 0) return res.status(400).json({ error: 'Invalid source ID.' });
    const rows = await db.query(
      `SELECT source_id, master_track_id, platform, external_track_id, stream_uri
       FROM Platform_Sources WHERE source_id = ? LIMIT 1`,
      [sourceId]
    );
    const source = rows[0];
    if (!source) return res.status(404).json({ error: 'Source not found.' });
    let verification;
    try {
      verification = await verifyPlatformSourceRow(source);
    } catch (error) {
      verification = { playable: false, reason: error?.message || 'Verification failed' };
    }
    const status = verification.playable ? 'Verified' : 'Unavailable';
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    await connection.execute(
      `UPDATE Platform_Sources SET is_available = ?, verification_status = ?, last_verified_at = NOW()
       WHERE source_id = ?`,
      [verification.playable ? 1 : 0, status, sourceId]
    );
    await writeAudit(connection, req.adminUser.user_id, 'admin_source_verified', 'Platform_Sources', sourceId, `Verification result: ${status}`);
    await connection.commit();
    return res.json({ source_id: sourceId, verification_status: status, reason: sanitizeText(verification.reason) });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.get('/match-reviews', async (req, res, next) => {
  try {
    const status = String(req.query.status || 'Pending');
    const rows = await db.query(
      `SELECT mr.review_id, mr.candidate_master_track_id, candidate.title AS candidate_title,
              mr.provider, mr.external_id, mr.provider_url, mr.title, mr.artists,
              mr.duration_ms, mr.match_score, mr.status, mr.created_at,
              u.username AS submitted_by
       FROM Match_Review_Queue mr
       INNER JOIN Master_Tracks candidate ON candidate.master_track_id = mr.candidate_master_track_id
       LEFT JOIN Users u ON u.user_id = mr.user_id
       WHERE (? = 'all' OR mr.status = ?)
       ORDER BY mr.created_at DESC LIMIT 100`,
      [status, status]
    );
    return res.json({ items: rows });
  } catch (error) {
    next(error);
  }
});

router.post('/match-reviews/:reviewId/resolve', async (req, res, next) => {
  let connection;
  try {
    const reviewId = Number(req.params.reviewId);
    const action = String(req.body?.action || '');
    if (!Number.isInteger(reviewId) || reviewId <= 0 || !REVIEW_ACTIONS.has(action)) {
      return res.status(400).json({ error: 'Choose merge, keep separate, or dismiss.' });
    }
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    const [reviews] = await connection.execute(
      `SELECT * FROM Match_Review_Queue WHERE review_id = ? AND status = 'Pending' FOR UPDATE`,
      [reviewId]
    );
    const review = reviews[0];
    if (!review) {
      await connection.rollback();
      return res.status(404).json({ error: 'Pending review not found.' });
    }
    if (action === 'dismiss') {
      await connection.execute(`UPDATE Match_Review_Queue SET status = 'Rejected' WHERE review_id = ?`, [reviewId]);
      await writeAudit(connection, req.adminUser.user_id, 'admin_match_review_dismissed', 'Match_Review_Queue', reviewId, 'Dismissed ambiguous catalog match');
      await connection.commit();
      return res.json({ resolved: true, action, review_id: reviewId });
    }

    const canonicalUrl = review.provider_url || (
      review.provider === 'Spotify' ? `https://open.spotify.com/track/${encodeURIComponent(review.external_id)}`
        : review.provider === 'YouTube' ? `https://www.youtube.com/watch?v=${encodeURIComponent(review.external_id)}`
          : null
    );
    if (!canonicalUrl) {
      await connection.rollback();
      return res.status(422).json({ error: 'A provider URL is required before this review can be resolved.' });
    }
    const verified = await verifyPlatformSourceRow({
      platform: review.provider,
      external_track_id: review.external_id,
      stream_uri: canonicalUrl,
    });
    if (!verified?.playable) {
      await connection.rollback();
      return res.status(422).json({ error: 'This provider source could not be verified as playable.' });
    }

    let masterTrackId = Number(review.candidate_master_track_id);
    if (action === 'separate') {
      const [genres] = await connection.execute(`SELECT genre_id FROM Genres WHERE genre_name = 'Unclassified' LIMIT 1`);
      let genreId = genres[0]?.genre_id;
      if (!genreId) {
        const [createdGenre] = await connection.execute(`INSERT INTO Genres (genre_name) VALUES ('Unclassified')`);
        genreId = createdGenre.insertId;
      }
      const [createdTrack] = await connection.execute(
        `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, status, is_demo, genre_source, artwork_url)
         VALUES (?, ?, ?, 'Active', FALSE, 'unknown', ?)`,
        [genreId, review.title, Math.max(Math.round((Number(review.duration_ms) || 0) / 1000), 1), review.artwork_url || null]
      );
      masterTrackId = createdTrack.insertId;
      await ensureTrackArtists(connection, masterTrackId, String(review.artists || '').split(',').map((name) => name.trim()));
    }

    const [existingSources] = await connection.execute(
      `SELECT source_id, master_track_id FROM Platform_Sources WHERE platform = ? AND external_track_id = ? LIMIT 1`,
      [review.provider, review.external_id]
    );
    if (existingSources.length && Number(existingSources[0].master_track_id) !== masterTrackId) {
      await connection.rollback();
      return res.status(409).json({ error: 'This provider item is already linked to a different catalog track.' });
    }
    let sourceId = existingSources[0]?.source_id;
    if (sourceId) {
      await connection.execute(
        `UPDATE Platform_Sources SET is_available = TRUE, verification_status = 'Verified',
           last_verified_at = NOW() WHERE source_id = ?`,
        [sourceId]
      );
    } else {
      const [createdSource] = await connection.execute(
        `INSERT INTO Platform_Sources
          (master_track_id, platform, external_track_id, stream_uri, is_available, verification_status, last_verified_at)
         VALUES (?, ?, ?, ?, TRUE, 'Verified', NOW())`,
        [masterTrackId, review.provider, review.external_id, verified.canonical_url || canonicalUrl]
      );
      sourceId = createdSource.insertId;
      await connection.execute(
        `INSERT INTO Source_Provenance
          (source_id, master_track_id, provider, external_id, origin_type, imported_by_user_id, rights_attribution_url)
         VALUES (?, ?, ?, ?, 'user_import', ?, ?)`,
        [sourceId, masterTrackId, review.provider, review.external_id, req.adminUser.user_id, verified.canonical_url || canonicalUrl]
      );
    }
    await connection.execute(
      `UPDATE Match_Review_Queue SET status = ?, candidate_master_track_id = ? WHERE review_id = ?`,
      [action === 'merge' ? 'Merged' : 'Kept_Separate', masterTrackId, reviewId]
    );
    await writeAudit(connection, req.adminUser.user_id, `admin_match_review_${action}`, 'Match_Review_Queue', reviewId, `Resolved provider match with action ${action}`);
    await connection.commit();
    return res.json({ resolved: true, action, review_id: reviewId, master_track_id: masterTrackId });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.get('/imports', async (req, res, next) => {
  try {
    const jobs = await db.query(
      `SELECT j.job_id, j.platform, j.external_playlist_id, j.tracks_processed,
              j.imported_count, j.matched_count, j.duplicate_count, j.skipped_count,
              j.review_queued_count, j.status, j.updated_at, u.user_id, u.username
       FROM Import_Jobs j LEFT JOIN Users u ON u.user_id = j.user_id
       ORDER BY j.updated_at DESC LIMIT 100`
    );
    return res.json({ jobs: jobs.map((job) => ({ ...job, error_summary: job.status === 'Failed' ? 'Provider import failed; error details withheld.' : null })) });
  } catch (error) {
    next(error);
  }
});

router.get('/uploads', async (req, res, next) => {
  try {
    const uploads = await db.query(
      `SELECT u.upload_id, u.owner_id, owner.username, u.original_filename, u.mime_type,
              u.file_size_bytes, u.rights_confirmed, u.created_at, mt.title,
              quota.used_bytes
       FROM Local_Uploads u
       INNER JOIN Users owner ON owner.user_id = u.owner_id
       INNER JOIN Master_Tracks mt ON mt.master_track_id = u.master_track_id
       LEFT JOIN (
         SELECT owner_id, SUM(file_size_bytes) AS used_bytes
         FROM Local_Uploads GROUP BY owner_id
       ) quota ON quota.owner_id = u.owner_id
       ORDER BY u.created_at DESC LIMIT 100`
    );
    return res.json({ uploads, quota_bytes_per_user: getUserQuotaBytes() });
  } catch (error) {
    next(error);
  }
});

router.delete('/uploads/:uploadId', async (req, res, next) => {
  const uploadId = Number(req.params.uploadId);
  if (!Number.isSafeInteger(uploadId) || uploadId <= 0) {
    return res.status(400).json({ error: 'Invalid upload id.' });
  }

  let connection;
  let storageKey;
  let ownerId;
  try {
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    const [uploads] = await connection.execute(
      `SELECT upload_id, owner_id, master_track_id, storage_key
       FROM Local_Uploads
       WHERE upload_id = ?
       FOR UPDATE`,
      [uploadId]
    );
    const upload = uploads[0];
    if (!upload) {
      await connection.rollback();
      return res.status(404).json({ error: 'Upload not found.' });
    }

    storageKey = upload.storage_key;
    ownerId = upload.owner_id;
    await connection.execute(
      'DELETE FROM Master_Tracks WHERE master_track_id = ?',
      [upload.master_track_id]
    );
    await writeAudit(
      connection,
      req.adminUser.user_id,
      'admin_user_upload_deleted',
      'Local_Uploads',
      uploadId,
      `Removed uploaded track for user ${ownerId}`
    );
    await connection.commit();
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    return next(error);
  } finally {
    if (connection) connection.release();
  }

  let storageCleanupPending = false;
  try {
    await deleteMediaFile(storageKey);
  } catch {
    storageCleanupPending = true;
    console.warn('[admin-upload-storage-cleanup-failed]');
  }
  getSearchTrie(true).catch(() => {});

  return res.status(storageCleanupPending ? 202 : 200).json({
    deleted: true,
    upload_id: uploadId,
    storage_cleanup_pending: storageCleanupPending,
  });
});

router.get('/audit', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200);
    const events = await db.query(
      `SELECT a.audit_id, a.user_id, u.username, a.action, a.resource_type,
              a.resource_id, a.outcome, a.detail, a.created_at
       FROM Audit_Logs a LEFT JOIN Users u ON u.user_id = a.user_id
       ORDER BY a.created_at DESC LIMIT ?`,
      [limit]
    );
    const abuse = await db.query(
      `SELECT event_type, LEFT(email_hash, 10) AS account_fingerprint,
              LEFT(ip_hash, 10) AS ip_fingerprint, created_at
       FROM OTP_Abuse_Events WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
       ORDER BY created_at DESC LIMIT ?`,
      [limit]
    );
    return res.json({
      events: events.map((row) => ({ ...row, detail: sanitizeText(row.detail) })),
      otp_abuse: abuse,
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
