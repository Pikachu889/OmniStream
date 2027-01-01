const express = require('express');
const db = require('../config/db');
const { getSearchTrie } = require('../services/dsaRegistry');
const { requireAuth } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimit');
const { normalizeArtworkUrl } = require('../providers');
const {
  getValidAccessToken,
  previewProviderPlaylistPage,
  importProviderPlaylistPage,
  exportOmniStreamPlaylist,
} = require('../services/providerSyncService');
const {
  getUserPlaylistDrift,
  suppressPlaylistDrift,
  resolvePlaylistDrift,
} = require('../services/playlistDriftService');

const { newMilestones } = require('../services/milestoneService');
const {
  BATCH_SIZE, findImportedDurationCandidates, repairImportedDurations,
} = require('../services/importDurationRepair');

const router = express.Router();
const driftCheckRateLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
const durationRepairRateLimiter = createRateLimiter({ windowMs: 60_000, max: 5 });

const SYNC_PLATFORMS = new Set(['Spotify', 'YouTube', 'SoundCloud']);
const EXPORT_PLATFORMS = new Set(['Spotify', 'YouTube']);

router.get('/import-duration-repair', driftCheckRateLimiter, requireAuth, async (req, res, next) => {
  try {
    const afterId = Number(req.query.after_id ?? 0);
    if (!Number.isSafeInteger(afterId) || afterId < 0) {
      return res.status(400).json({ error: 'Invalid repair cursor.' });
    }
    res.set('Cache-Control', 'private, no-store');
    const rows = await findImportedDurationCandidates(req.user.user_id, afterId);
    const tracks = rows.slice(0, BATCH_SIZE);
    return res.json({ tracks, next_after_id: rows.length > BATCH_SIZE ? tracks.at(-1).master_track_id : null });
  } catch (error) {
    return next(error);
  }
});

router.post('/import-duration-repair', durationRepairRateLimiter, requireAuth, async (req, res, next) => {
  try {
    const { confirm, track_ids: ids } = req.body || {};
    if (confirm !== true || !Array.isArray(ids) || ids.length < 1 || ids.length > BATCH_SIZE
      || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      return res.status(400).json({ error: 'Confirm a valid batch of imported tracks to repair.' });
    }
    res.set('Cache-Control', 'private, no-store');
    return res.json(await repairImportedDurations(req.user.user_id, [...new Set(ids)]));
  } catch (error) {
    return next(error);
  }
});

router.post('/import', requireAuth, async (req, res, next) => {
  if (process.env.ENABLE_LEGACY_SYNC !== 'true') {
    return res.status(410).json({
      error: 'Legacy sync import retired; use POST /api/sync/:platform/import-page',
    });
  }
  let connection;
  const { platform, tracks } = req.body || {};
  const userId = req.user.user_id;

  if (!SYNC_PLATFORMS.has(platform)) {
    return res.status(400).json({ error: 'platform must be Spotify, YouTube, or SoundCloud' });
  }
  if (!Array.isArray(tracks) || tracks.length === 0 || tracks.length > 200) {
    return res.status(400).json({ error: 'tracks must be a non-empty array (max 200)' });
  }

  try {
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    // Verify user has an active account (and check connected account without exposing tokens)
    const [userRows] = await connection.execute(
      `SELECT user_id FROM Users WHERE user_id = ? AND account_status = 'Active' LIMIT 1`,
      [userId]
    );
    if (!userRows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'Active user not found' });
    }

    let processed = 0;
    const errors = [];

    for (let i = 0; i < tracks.length; i++) {
      const item = tracks[i] || {};
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      const duration = Number(item.duration_seconds);
      const externalId = typeof item.external_track_id === 'string' ? item.external_track_id.trim() : '';
      const streamUri = typeof item.stream_uri === 'string' ? item.stream_uri.trim() : '';
      const genreId = Number(item.genre_id) || 1;
      const artworkUrl = normalizeArtworkUrl(item.artwork_url || item.cover_art_url);

      if (!title || !Number.isInteger(duration) || duration <= 0 || !externalId || !streamUri) {
        errors.push(`Row ${i}: missing or invalid track fields`);
        continue;
      }

      const [existingSource] = await connection.execute(
        `SELECT master_track_id FROM Platform_Sources
         WHERE platform = ? AND external_track_id = ? LIMIT 1`,
        [platform, externalId]
      );

      let masterTrackId;
      if (existingSource.length) {
        masterTrackId = existingSource[0].master_track_id;
        if (artworkUrl) {
          await connection.execute(
            `UPDATE Master_Tracks SET artwork_url = COALESCE(artwork_url, ?) WHERE master_track_id = ?`,
            [artworkUrl, masterTrackId]
          );
        }
      } else {
        const isrc = typeof item.isrc_code === 'string' && item.isrc_code.trim()
          ? item.isrc_code.trim()
          : null;

        const [trackResult] = await connection.execute(
          `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, artwork_url)
           VALUES (?, ?, ?, ?, 'Active', ?)`,
          [genreId, title, duration, isrc, artworkUrl]
        );
        masterTrackId = trackResult.insertId;

        await connection.execute(
          `INSERT INTO Platform_Sources
             (master_track_id, platform, external_track_id, stream_uri, is_available)
           VALUES (?, ?, ?, ?, TRUE)`,
          [masterTrackId, platform, externalId, streamUri]
        );
      }

      await connection.execute(
        `INSERT IGNORE INTO User_Saved_Tracks (user_id, master_track_id) VALUES (?, ?)`,
        [userId, masterTrackId]
      );
      processed += 1;
    }

    const status = errors.length === 0
      ? 'Success'
      : processed > 0
        ? 'Partial_Failure'
        : 'Rolled_Back';

    if (status === 'Rolled_Back') {
      await connection.rollback();
      // Log rolled back attempt in a separate autocommit query
      await db.query(
        `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
         VALUES (?, ?, 'Import', 0, 'Rolled_Back', ?)`,
        [userId, platform, errors.slice(0, 5).join('; ')]
      );
      return res.status(422).json({
        tracks_processed: 0,
        status: 'Rolled_Back',
        error_message: errors.slice(0, 5).join('; '),
      });
    }

    const errorMessage = errors.length ? errors.slice(0, 5).join('; ') : null;
    await connection.execute(
      `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
       VALUES (?, ?, 'Import', ?, ?, ?)`,
      [userId, platform, processed, status, errorMessage]
    );

    await connection.execute(
      `UPDATE Connected_Accounts SET last_synced_at = NOW()
       WHERE user_id = ? AND platform_name = ?`,
      [userId, platform]
    );

    await connection.commit();
    // Refresh search Trie in background on next search
    getSearchTrie(true).catch(() => {});

    return res.status(200).json({
      tracks_processed: processed,
      status,
      error_message: errorMessage,
    });
  } catch (err) {
    if (connection) {
      await connection.rollback().catch(() => {});
      await db.query(
        `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
         VALUES (?, ?, 'Import', 0, 'Rolled_Back', ?)`,
        [userId, platform, 'Transaction rolled back due to database error']
      ).catch(() => {});
    }
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

router.post('/export', requireAuth, async (req, res, next) => {
  if (process.env.ENABLE_LEGACY_SYNC !== 'true') {
    return res.status(410).json({
      error: 'Legacy sync export retired; use POST /api/sync/:platform/export-playlist',
    });
  }
  let connection;
  const { playlist_id, platform } = req.body || {};
  const userId = req.user.user_id;

  if (!Number.isInteger(Number(playlist_id)) || Number(playlist_id) <= 0) {
    return res.status(400).json({ error: 'Valid playlist_id is required' });
  }
  if (!SYNC_PLATFORMS.has(platform)) {
    return res.status(400).json({ error: 'platform must be Spotify, YouTube, or SoundCloud' });
  }

  const playlistId = Number(playlist_id);

  try {
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    const [connRows] = await connection.execute(
      `SELECT connection_id FROM Connected_Accounts
       WHERE user_id = ? AND platform_name = ? LIMIT 1`,
      [userId, platform]
    );
    if (!connRows.length) {
      await connection.rollback();
      await db.query(
        `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
         VALUES (?, ?, 'Export', 0, 'Rolled_Back', ?)`,
        [userId, platform, `No connected ${platform} account found`]
      );
      return res.status(404).json({
        tracks_processed: 0,
        status: 'Rolled_Back',
        error_message: `No connected ${platform} account found`,
      });
    }

    const [tracks] = await connection.execute(
      `SELECT pt.master_track_id, ps.external_track_id
       FROM Playlist_Tracks pt
       LEFT JOIN Platform_Sources ps
         ON ps.master_track_id = pt.master_track_id
        AND ps.platform = ?
        AND ps.is_available = TRUE
       WHERE pt.playlist_id = ?`,
      [platform, playlistId]
    );

    const exportable = tracks.filter((t) => t.external_track_id !== null).length;
    const status = exportable === tracks.length
      ? 'Success'
      : exportable > 0
        ? 'Partial_Failure'
        : 'Rolled_Back';

    const errorMessage =
      exportable < tracks.length
        ? `${tracks.length - exportable} track(s) lack an available ${platform} mapping`
        : null;

    if (status === 'Rolled_Back') {
      await connection.rollback();
      await db.query(
        `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
         VALUES (?, ?, 'Export', 0, 'Rolled_Back', ?)`,
        [userId, platform, errorMessage || 'No exportable tracks']
      );
      return res.status(422).json({
        tracks_processed: 0,
        status: 'Rolled_Back',
        error_message: errorMessage || 'No exportable tracks',
      });
    }

    await connection.execute(
      `UPDATE Playlists SET last_exported_at = NOW() WHERE playlist_id = ?`,
      [playlistId]
    );

    await connection.execute(
      `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
       VALUES (?, ?, 'Export', ?, ?, ?)`,
      [userId, platform, exportable, status, errorMessage]
    );

    await connection.commit();

    return res.json({
      tracks_processed: exportable,
      status,
      error_message: errorMessage,
    });
  } catch (err) {
    if (connection) {
      await connection.rollback().catch(() => {});
    }
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

router.get('/jobs', requireAuth, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const jobs = await db.query(
      `SELECT job_id, platform, external_playlist_id, idempotency_key, checkpoint_cursor,
              tracks_processed, imported_count, matched_count, duplicate_count, skipped_count,
              review_queued_count, status, last_error, created_at, updated_at
       FROM Import_Jobs WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?`,
      [req.user.user_id, limit]
    );
    return res.json({ jobs });
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/resume', requireAuth, async (req, res, next) => {
  try {
    const jobId = Number(req.params.jobId);
    if (!Number.isInteger(jobId) || jobId <= 0) {
      return res.status(400).json({ error: 'Invalid import job id' });
    }
    const rows = await db.query(
      `SELECT job_id, platform, external_playlist_id, idempotency_key, checkpoint_cursor, status
       FROM Import_Jobs WHERE job_id = ? AND user_id = ? LIMIT 1`,
      [jobId, req.user.user_id]
    );
    const job = rows[0];
    if (!job) return res.status(404).json({ error: 'Import job not found' });
    if (job.status === 'Completed') return res.status(409).json({ error: 'Import job is already complete' });

    const { adapter, accessToken } = await getValidAccessToken(req.user.user_id, job.platform);
    const sourceList = await adapter.listUserPlaylists(accessToken);
    const source = (sourceList.playlists || []).find(
      (entry) => String(entry.id) === String(job.external_playlist_id)
    );
    const result = await importProviderPlaylistPage(
      req.user.user_id,
      job.platform,
      job.external_playlist_id,
      source?.title,
      job.checkpoint_cursor || undefined,
      job.idempotency_key,
      50
    );
    return res.status(result.rate_limited ? 429 : 200).json({
      job_id: jobId, ...result, new_milestones: await newMilestones(req.user.user_id),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/playlist-drift', driftCheckRateLimiter, requireAuth, async (req, res, next) => {
  try {
    const result = await getUserPlaylistDrift(req.user.user_id);
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

router.patch('/playlist-drift/:linkId', requireAuth, async (req, res, next) => {
  try {
    const linkId = Number(req.params.linkId);
    const result = await suppressPlaylistDrift({
      userId: req.user.user_id,
      linkId,
      action: req.body?.action,
      revision: req.body?.revision,
      snoozeHours: req.body?.snooze_hours,
    });
    return res.json(result);
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(Object.prototype.hasOwnProperty.call(err, 'current_revision')
          ? { current_revision: err.current_revision }
          : {}),
      });
    }
    next(err);
  }
});

router.post('/playlist-drift/:linkId/resolve', requireAuth, async (req, res, next) => {
  try {
    const linkId = Number(req.params.linkId);
    const result = await resolvePlaylistDrift({
      userId: req.user.user_id,
      linkId,
      action: req.body?.action,
      revision: req.body?.revision,
      approved: req.body?.approved,
      idempotencyKey: req.body?.idempotency_key || req.headers['idempotency-key'],
    });
    return res.json(result);
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(Object.prototype.hasOwnProperty.call(err, 'current_revision')
          ? { current_revision: err.current_revision }
          : {}),
      });
    }
    next(err);
  }
});

router.get('/:platform/playlists', requireAuth, async (req, res, next) => {
  try {
    const { platform } = req.params;
    if (!SYNC_PLATFORMS.has(platform)) {
      return res.status(400).json({ error: 'Unsupported platform' });
    }
    const cursor = req.query.cursor ? String(req.query.cursor) : undefined;
    const { adapter, accessToken } = await getValidAccessToken(req.user.user_id, platform);
    const data = await adapter.listUserPlaylists(accessToken, cursor);
    return res.json({ platform, ...data });
  } catch (err) {
    next(err);
  }
});

router.post('/:platform/preview', requireAuth, async (req, res, next) => {
  try {
    const { platform } = req.params;
    const { playlist_id, cursor } = req.body || {};
    if (!SYNC_PLATFORMS.has(platform)) {
      return res.status(400).json({ error: 'Unsupported platform' });
    }
    if (!playlist_id) {
      return res.status(400).json({ error: 'playlist_id is required' });
    }
    const result = await previewProviderPlaylistPage(
      req.user.user_id,
      platform,
      String(playlist_id),
      cursor ? String(cursor) : undefined
    );
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/:platform/import-page', requireAuth, async (req, res, next) => {
  try {
    const { platform } = req.params;
    const { playlist_id, title, cursor, idempotency_key, limit } = req.body || {};
    const idemKey = req.headers['idempotency-key'] || idempotency_key;
    if (!SYNC_PLATFORMS.has(platform)) {
      return res.status(400).json({ error: 'Unsupported platform' });
    }
    if (!playlist_id) {
      return res.status(400).json({ error: 'playlist_id is required' });
    }
    const result = await importProviderPlaylistPage(
      req.user.user_id,
      platform,
      String(playlist_id),
      title ? String(title) : undefined,
      cursor ? String(cursor) : undefined,
      idemKey ? String(idemKey) : null,
      Math.min(Math.max(Number(limit) || 25, 1), 50)
    );
    return res.status(result.rate_limited ? 429 : 200).json({
      ...result, new_milestones: await newMilestones(req.user.user_id),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:platform/export-playlist', requireAuth, async (req, res, next) => {
  try {
    const { platform } = req.params;
    const { playlist_id, approved } = req.body || {};
    if (!EXPORT_PLATFORMS.has(platform)) {
      return res.status(400).json({
        error: 'Playlist export is supported only for Spotify and YouTube',
        code: 'UNSUPPORTED',
      });
    }
    if (!Number.isInteger(Number(playlist_id)) || Number(playlist_id) <= 0) {
      return res.status(400).json({ error: 'Valid playlist_id is required' });
    }
    if (approved !== true) {
      return res.status(400).json({
        error: 'User approval is required before modifying an external playlist',
        code: 'APPROVAL_REQUIRED',
      });
    }
    const result = await exportOmniStreamPlaylist(
      req.user.user_id,
      platform,
      Number(playlist_id),
      approved
    );
    if (result?.status === 'Success' && Number(result.tracks_processed) > 0) {
      return res.json({
        ...result,
        new_milestones: await newMilestones(req.user.user_id),
      });
    }
    return res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
