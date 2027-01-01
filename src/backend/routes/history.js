const express = require('express');
const db = require('../config/db');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimit');
const { getProviderAdapter, normalizeArtworkUrl } = require('../providers');
const { getTrackPlayCounts } = require('../services/playStatsService');
const { newMilestones } = require('../services/milestoneService');
const {
  startPlaybackEvidence,
  checkpointPlaybackEvidence,
  stopPlaybackEvidence,
} = require('../services/milestoneEvidenceService');

const listening = require('../services/listeningHistoryService');

const router = express.Router();
const evidenceRateLimiter = createRateLimiter({ windowMs: 60_000, max: 120 });

function evidenceHandler(fn) {
  return async (req, res, next) => {
    try {
      const result = await fn(req);
      return res.status(result.status ?? 200).json(result.body ?? result);
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
        });
      }
      return next(err);
    }
  };
}

function privateHistory(handler) {
  return async (req, res, next) => {
    try {
      const result = await handler(req.user.user_id, req);
      return res.status(result.status ?? 200).json(result.body ?? result);
    } catch (error) {
      next(error);
    }
  };
}

router.get('/summary', listening.privateResponse, requireAuth, privateHistory(listening.summary));
router.get('/listens', listening.privateResponse, requireAuth, privateHistory(
  (userId, req) => listening.list(userId, req.query)
));
router.post('/import/spotify', listening.privateResponse, requireAuth,
  (req, res, next) => req.is('application/octet-stream') ||
    /^application\/octet-stream(?:\s*;|\s*$)/i.test(req.get('Content-Type') || '')
    ? next() : res.status(415).json({ error: 'Use application/octet-stream for Spotify history uploads' }),
  express.raw({ type: 'application/octet-stream', limit: listening.MAX_IMPORT_BYTES, inflate: false }),
  privateHistory((userId, req) => listening.importExtended(userId, req.body))
);
router.put('/spotify-sync', listening.privateResponse, requireAuth, privateHistory(
  (userId, req) => listening.setSpotifySync(userId, req.body?.enabled)
));
router.delete('/imported', listening.privateResponse, requireAuth, privateHistory(
  (userId, req) => listening.removeImported(userId, req.body)
));

router.post(
  '/evidence/start',
  listening.privateResponse,
  requireAuth,
  evidenceRateLimiter,
  evidenceHandler((req) => startPlaybackEvidence({
    userId: req.user.user_id,
    body: req.body,
    verifyLiveOfficialSource,
  }))
);

router.post(
  '/evidence/checkpoint',
  listening.privateResponse,
  requireAuth,
  evidenceRateLimiter,
  evidenceHandler((req) => checkpointPlaybackEvidence({
    userId: req.user.user_id,
    body: req.body,
  }))
);

router.post(
  '/evidence/stop',
  listening.privateResponse,
  requireAuth,
  evidenceRateLimiter,
  evidenceHandler((req) => stopPlaybackEvidence({
    userId: req.user.user_id,
    body: req.body,
  }))
);

function createFeedbackRateLimiter({ windowMs = 60_000, max = 60 } = {}) {
  const hits = new Map();
  let lastCleanupAt = 0;

  return function feedbackRateLimitMiddleware(req, res, next) {
    const rawMax = process.env.RATE_LIMIT_MAX;
    const configuredMax = rawMax ? Number(rawMax) : NaN;
    const maxAllowed = Number.isFinite(configuredMax)
      ? (configuredMax <= 0 ? configuredMax : Math.min(configuredMax, max))
      : max;
    if (maxAllowed <= 0) return next();

    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    if (now - lastCleanupAt >= windowMs || hits.size >= 5000) {
      for (const [client, entry] of hits) {
        if (now >= entry.resetAt) hits.delete(client);
      }
      if (hits.size >= 5000) {
        let removed = 0;
        for (const client of hits.keys()) {
          hits.delete(client);
          removed += 1;
          if (removed >= 1000) break;
        }
      }
      lastCleanupAt = now;
    }

    let entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(maxAllowed - entry.count, 0);
    res.setHeader('X-RateLimit-Limit', String(maxAllowed));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (entry.count > maxAllowed) {
      const retryAfter = Math.max(Math.ceil((entry.resetAt - now) / 1000), 1);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: 'Too many requests; please try again later',
        retry_after_seconds: retryAfter,
      });
    }

    return next();
  };
}

const feedbackRateLimiter = createFeedbackRateLimiter({ windowMs: 60_000, max: 60 });
const countsRateLimiter = createFeedbackRateLimiter({ windowMs: 60_000, max: 90 });
const PLATFORMS = new Set(['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload']);
const LIVE_PROVIDERS = new Set(['Spotify', 'YouTube', 'SoundCloud']);
const FEEDBACK_OUTCOMES = new Set(['skipped', 'completed']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function verifyLiveOfficialSource(platform, externalId, canonicalUrl = null) {
  if (!LIVE_PROVIDERS.has(platform) || !externalId) return null;
  const adapter = getProviderAdapter(platform);
  if (!adapter || typeof adapter.verifySource !== 'function') return null;

  const isOfficialConfigured = platform === 'YouTube'
    ? Boolean(adapter.isSearchConfigured?.())
    : Boolean(adapter.isConfigured?.());
  if (!isOfficialConfigured) return null;

  let streamUri = canonicalUrl || null;
  if (!streamUri) {
    if (platform === 'Spotify') streamUri = `https://open.spotify.com/track/${externalId}`;
    else if (platform === 'YouTube') streamUri = `https://www.youtube.com/watch?v=${externalId}`;
  }

  try {
    const verified = await adapter.verifySource(externalId, streamUri, { officialOnly: true });
    if (!verified || verified.playable === false || !verified.canonical_url) return null;
    return verified;
  } catch {
    return null;
  }
}

async function handleExistingOccurrence(existing, incoming, req, res) {
  const { masterTrackId, source, externalId, duration, occurrenceId } = incoming;

  // Verify immutable first-accepted identity
  if (existing.master_track_id != null) {
    if (masterTrackId == null || Number(masterTrackId) !== Number(existing.master_track_id)) {
      return res.status(409).json({
        error: 'Listening occurrence identity conflicts with existing record',
        code: 'OCCURRENCE_CONFLICT',
      });
    }
    // Check private upload ownership if applicable
    if (source === 'Local_Upload' || existing.source_used === 'Local_Upload') {
      const uploadRows = await db.query(
        `SELECT MAX(lu.owner_id) AS local_upload_owner_id
         FROM Local_Uploads lu
         WHERE lu.master_track_id = ?`,
        [Number(existing.master_track_id)]
      ).catch(() => []);
      const ownerId = uploadRows?.[0]?.local_upload_owner_id;
      if (ownerId == null) {
        return res.status(404).json({ error: 'Local upload source not found for user' });
      }
      if (Number(ownerId) !== Number(req.user.user_id)) {
        return res.status(403).json({ error: 'Forbidden: cannot update playback for another user\'s private upload' });
      }
    }
  } else {
    if (
      masterTrackId != null
      || String(existing.source_used || '') !== source
      || String(existing.external_id ?? '') !== String(externalId ?? '')
    ) {
      return res.status(409).json({
        error: 'Listening occurrence identity conflicts with existing record',
        code: 'OCCURRENCE_CONFLICT',
      });
    }
  }

  const prevDuration = Math.max(0, Number(existing.duration_listened_seconds) || 0);
  await db.query(
    `UPDATE Listening_History
     SET duration_listened_seconds = GREATEST(duration_listened_seconds, ?)
     WHERE history_id = ? AND user_id = ?`,
    [duration, existing.history_id, req.user.user_id]
  );

  let ackedDuration = Math.max(prevDuration, duration);
  try {
    const reread = await db.query(
      `SELECT duration_listened_seconds
       FROM Listening_History
       WHERE history_id = ? AND user_id = ?
       LIMIT 1`,
      [existing.history_id, req.user.user_id]
    );
    if (reread.length && Number.isFinite(Number(reread[0].duration_listened_seconds))) {
      ackedDuration = Math.max(ackedDuration, Number(reread[0].duration_listened_seconds));
    }
  } catch {
    // Keep monotonic max fallback
  }

  try {
    await listening.syncAppOccurrence(req.user.user_id, occurrenceId, {
      updateExisting: true,
      durationMs: ackedDuration * 1000,
    });
  } catch {
    // A canonical history sync failure must not fail an accepted listening checkpoint
  }

  return res.status(200).json({
    history_id: existing.history_id,
    master_track_id: existing.master_track_id ?? null,
    occurrence_id: existing.occurrence_id,
    duration_listened_seconds: ackedDuration,
    deduplicated: true,
    updated: ackedDuration > prevDuration,
    new_milestones: await newMilestones(req.user.user_id),
  });
}

router.post('/', requireAuth, async (req, res, next) => {
  try {
    const rawOccurrenceId = req.body?.occurrence_id;
    const hasOccurrenceId =
      rawOccurrenceId !== undefined &&
      rawOccurrenceId !== null &&
      String(rawOccurrenceId).trim() !== '';

    // Legacy path (no occurrence_id): preserve exact SQL shape and response for existing callers/tests.
    if (!hasOccurrenceId) {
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
      try {
        await db.getPool().query('CALL sp_recalculate_taste_profile(?)', [req.user.user_id]);
      } catch {
        // Taste profile recalculation failures must not fail a succeeded history insert
      }
      return res.status(201).json({ history_id: result.insertId, master_track_id: trackId });
    }

    // Strict qualified occurrence path
    const occurrenceId = String(rawOccurrenceId).trim().toLowerCase();
    if (!UUID_RE.test(occurrenceId)) {
      return res.status(400).json({ error: 'occurrence_id must be a valid UUID' });
    }

    const source = String(req.body?.source_used || '');
    if (!PLATFORMS.has(source)) {
      return res.status(400).json({ error: 'Valid source_used is required' });
    }

    const rawDuration = Number(req.body?.duration_listened_seconds);
    if (!Number.isFinite(rawDuration) || rawDuration < 0) {
      return res.status(400).json({ error: 'duration_listened_seconds must be a non-negative number' });
    }
    const duration = Math.min(Math.max(Math.round(rawDuration), 0), 86400);

    const externalId = typeof req.body?.external_id === 'string' && req.body.external_id.trim()
      ? req.body.external_id.trim().slice(0, 255)
      : null;
    const rawUpdateOnly = req.body?.update_only;
    if (rawUpdateOnly !== undefined && typeof rawUpdateOnly !== 'boolean') {
      return res.status(400).json({ error: 'update_only must be a boolean' });
    }
    const updateOnly = rawUpdateOnly === true;

    const rawMasterTrackId = req.body?.master_track_id;
    let masterTrackId = null;
    if (rawMasterTrackId !== undefined && rawMasterTrackId !== null && rawMasterTrackId !== '') {
      const parsedId = Number(rawMasterTrackId);
      if (!Number.isInteger(parsedId) || parsedId <= 0) {
        return res.status(400).json({ error: 'master_track_id must be a positive integer or null' });
      }
      masterTrackId = parsedId;
    }

    // Idempotency & cumulative checkpoint fast-path for existing (user_id, occurrence_id)
    const existingRows = await db.query(
      `SELECT history_id, master_track_id, source_used, external_id, occurrence_id, duration_listened_seconds
       FROM Listening_History
       WHERE user_id = ? AND occurrence_id = ?
       LIMIT 1`,
      [req.user.user_id, occurrenceId]
    );
    if (existingRows.length) {
      return handleExistingOccurrence(
        existingRows[0],
        { masterTrackId, source, externalId, duration, occurrenceId },
        req,
        res
      );
    }

    if (updateOnly) {
      return res.status(404).json({
        error: 'Listening occurrence not found',
        code: 'OCCURRENCE_NOT_FOUND',
      });
    }

    let verifiedLiveMeta = null;

    if (masterTrackId != null) {
      const trackRows = await db.query(
        `SELECT mt.master_track_id, mt.status, mt.is_demo,
                (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id
         FROM Master_Tracks mt
         WHERE mt.master_track_id = ?
         LIMIT 1`,
        [masterTrackId]
      );
      const track = trackRows[0];
      if (!track || track.status !== 'Active' || Boolean(track.is_demo)) {
        return res.status(404).json({ error: 'Playable track not found' });
      }
      if (track.local_upload_owner_id != null && Number(track.local_upload_owner_id) !== Number(req.user.user_id)) {
        return res.status(403).json({ error: 'Forbidden: cannot log playback for another user\'s private upload' });
      }

      if (source === 'Local_Upload') {
        if (track.local_upload_owner_id == null || Number(track.local_upload_owner_id) !== Number(req.user.user_id)) {
          return res.status(404).json({ error: 'Local upload source not found for user' });
        }
      } else {
        const srcRows = await db.query(
          `SELECT 1
           FROM Platform_Sources ps
           WHERE ps.master_track_id = ? AND ps.platform = ? AND ps.is_available = TRUE
           LIMIT 1`,
          [masterTrackId, source]
        );
        if (!srcRows.length) {
          if (!externalId) {
            return res.status(404).json({ error: 'Verified source not found for this track' });
          }
          verifiedLiveMeta = await verifyLiveOfficialSource(source, externalId, req.body?.canonical_url);
          if (!verifiedLiveMeta) {
            return res.status(422).json({ error: 'Live provider source could not be officially verified' });
          }
        }
      }
    } else {
      if (source === 'Local_Upload') {
        return res.status(400).json({ error: 'master_track_id is required for Local_Upload history' });
      }
      if (!externalId) {
        return res.status(400).json({ error: 'external_id is required when master_track_id is null' });
      }
      verifiedLiveMeta = await verifyLiveOfficialSource(source, externalId, req.body?.canonical_url);
      if (!verifiedLiveMeta) {
        return res.status(422).json({ error: 'Live provider source could not be officially verified' });
      }
    }

    const rawTitle = typeof req.body?.track_title === 'string' && req.body.track_title.trim()
      ? req.body.track_title.trim()
      : (typeof verifiedLiveMeta?.title === 'string' ? verifiedLiveMeta.title.trim() : '');
    const trackTitle = rawTitle ? rawTitle.slice(0, 255) : null;

    let rawArtists = '';
    if (typeof req.body?.track_artists === 'string' && req.body.track_artists.trim()) {
      rawArtists = req.body.track_artists.trim();
    } else if (Array.isArray(req.body?.track_artists)) {
      rawArtists = req.body.track_artists.map((a) => String(a || '').trim()).filter(Boolean).join(', ');
    } else if (Array.isArray(verifiedLiveMeta?.artists)) {
      rawArtists = verifiedLiveMeta.artists.join(', ');
    }
    const trackArtists = rawArtists ? rawArtists.slice(0, 255) : null;
    const artworkUrl = normalizeArtworkUrl(req.body?.artwork_url || verifiedLiveMeta?.artwork_url);

    let insertResult;
    try {
      insertResult = await db.query(
        `INSERT INTO Listening_History
           (user_id, master_track_id, source_used, duration_listened_seconds,
            occurrence_id, external_id, track_title, track_artists, artwork_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.user.user_id,
          masterTrackId,
          source,
          duration,
          occurrenceId,
          externalId,
          trackTitle,
          trackArtists,
          artworkUrl,
        ]
      );
    } catch (insertErr) {
      if (insertErr?.code === 'ER_DUP_ENTRY') {
        const dupRows = await db.query(
          `SELECT history_id, master_track_id, source_used, external_id, occurrence_id, duration_listened_seconds
           FROM Listening_History
           WHERE user_id = ? AND occurrence_id = ?
           LIMIT 1`,
          [req.user.user_id, occurrenceId]
        );
        if (dupRows.length) {
          return handleExistingOccurrence(
            dupRows[0],
            { masterTrackId, source, externalId, duration, occurrenceId },
            req,
            res
          );
        }
      }
      throw insertErr;
    }

    try {
      await listening.syncAppOccurrence(req.user.user_id, occurrenceId, {
        verifiedYouTube: verifiedLiveMeta?.category_id === '10' && /^[A-Za-z0-9_-]{11}$/.test(externalId ?? ''),
      });
    } catch {
      // A canonical history failure cannot undo the qualified history insert.
    }

    try {
      await db.getPool().query('CALL sp_recalculate_taste_profile(?)', [req.user.user_id]);
    } catch {
      // Taste profile refresh errors must never fail a succeeded history insert
    }

    return res.status(201).json({
      history_id: insertResult.insertId,
      master_track_id: masterTrackId,
      occurrence_id: occurrenceId,
      duration_listened_seconds: duration,
      deduplicated: false,
      new_milestones: await newMilestones(req.user.user_id),
    });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/counts',
  (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Authorization');
    next();
  },
  countsRateLimiter,
  optionalAuth,
  async (req, res, next) => {
    try {
      const rawIncludeReported = req.body?.include_reported;
      if (rawIncludeReported !== undefined && typeof rawIncludeReported !== 'boolean') {
        return res.status(400).json({ error: 'include_reported must be a boolean' });
      }
      const result = await getTrackPlayCounts({
        tracks: req.body?.tracks,
        userId: req.user?.user_id || null,
        includeReported: rawIncludeReported !== undefined ? rawIncludeReported : true,
      });
      return res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

router.get('/recent', requireAuth, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    const recent = await db.query(
      `SELECT lh.history_id, lh.master_track_id, lh.source_used, lh.played_at,
              lh.duration_listened_seconds, lh.occurrence_id, lh.external_id,
              COALESCE(mt.title, lh.track_title, 'Untitled Track') AS title,
              mt.duration_seconds,
              g.genre_name,
              COALESCE(GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', '), lh.track_artists, '') AS artists,
              COALESCE(MAX(al.cover_art_url), MAX(mt.artwork_url), lh.artwork_url) AS cover_art_url
       FROM Listening_History lh
       LEFT JOIN Master_Tracks mt ON mt.master_track_id = lh.master_track_id
       LEFT JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       LEFT JOIN Albums al ON al.album_id = mt.album_id
       WHERE lh.user_id = ?
       GROUP BY lh.history_id, lh.master_track_id, lh.source_used, lh.played_at,
                lh.duration_listened_seconds, lh.occurrence_id, lh.external_id,
                mt.title, lh.track_title, mt.duration_seconds, g.genre_name,
                lh.track_artists, lh.artwork_url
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

function feedbackMatchesExisting(existing, incoming) {
  return (
    String(existing.outcome) === incoming.outcome
    && String(existing.source_used) === incoming.sourceUsed
    && (existing.master_track_id ?? null) === (incoming.masterTrackId ?? null)
    && (existing.external_id ?? null) === (incoming.externalId ?? null)
  );
}

router.post('/feedback', requireAuth, feedbackRateLimiter, async (req, res, next) => {
  try {
    const rawOccurrenceId = req.body?.occurrence_id;
    const occurrenceId = typeof rawOccurrenceId === 'string' ? rawOccurrenceId.trim().toLowerCase() : '';
    if (!UUID_RE.test(occurrenceId)) {
      return res.status(400).json({ error: 'occurrence_id must be a valid UUID' });
    }

    const outcome = typeof req.body?.outcome === 'string' ? req.body.outcome.trim().toLowerCase() : '';
    if (!FEEDBACK_OUTCOMES.has(outcome)) {
      return res.status(400).json({ error: 'outcome must be skipped or completed' });
    }

    const sourceUsed = typeof req.body?.source_used === 'string' ? req.body.source_used.trim() : '';
    if (!PLATFORMS.has(sourceUsed)) {
      return res.status(400).json({ error: 'Valid source_used is required' });
    }

    const rawMeasured = req.body?.measured_seconds;
    const rawDuration = req.body?.duration_seconds;
    if (
      rawMeasured === undefined || rawMeasured === null || rawMeasured === '' || typeof rawMeasured === 'boolean'
      || rawDuration === undefined || rawDuration === null || rawDuration === '' || typeof rawDuration === 'boolean'
    ) {
      return res.status(400).json({ error: 'measured_seconds and duration_seconds are required numbers' });
    }
    const measuredNum = Number(rawMeasured);
    const durationNum = Number(rawDuration);
    if (
      !Number.isFinite(measuredNum) || measuredNum < 0 || measuredNum > 86400
      || !Number.isFinite(durationNum) || durationNum < 0 || durationNum > 86400
    ) {
      return res.status(400).json({ error: 'measured_seconds and duration_seconds must be between 0 and 86400' });
    }
    const measuredSeconds = Math.round(measuredNum);
    const durationSeconds = Math.round(durationNum);

    const rawMasterTrackId = req.body?.master_track_id;
    let masterTrackId = null;
    if (rawMasterTrackId !== undefined && rawMasterTrackId !== null && rawMasterTrackId !== '') {
      const parsedId = Number(rawMasterTrackId);
      if (!Number.isInteger(parsedId) || parsedId <= 0) {
        return res.status(400).json({ error: 'master_track_id must be a positive integer or null' });
      }
      masterTrackId = parsedId;
    }

    const rawExternalId = req.body?.external_id;
    let externalId = null;
    if (rawExternalId !== undefined && rawExternalId !== null && rawExternalId !== '') {
      if (typeof rawExternalId !== 'string' || rawExternalId.trim().length > 255) {
        return res.status(400).json({ error: 'external_id must be a string up to 255 characters' });
      }
      externalId = rawExternalId.trim();
    }

    if (sourceUsed === 'Local_Upload' && masterTrackId == null) {
      return res.status(400).json({ error: 'master_track_id is required for Local_Upload feedback' });
    }
    if (masterTrackId == null && !externalId) {
      return res.status(400).json({ error: 'external_id is required when master_track_id is null' });
    }

    // Authorize exact track visibility & source before idempotency/insert
    if (masterTrackId != null) {
      const trackRows = await db.query(
        `SELECT mt.master_track_id, mt.status, mt.is_demo,
                (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id
         FROM Master_Tracks mt
         WHERE mt.master_track_id = ?
         LIMIT 1`,
        [masterTrackId]
      );
      const track = trackRows[0];
      if (!track || track.status !== 'Active' || Boolean(track.is_demo)) {
        return res.status(404).json({ error: 'Playable track not found' });
      }
      if (track.local_upload_owner_id != null && Number(track.local_upload_owner_id) !== Number(req.user.user_id)) {
        return res.status(404).json({ error: 'Playable track not found' });
      }

      if (sourceUsed === 'Local_Upload') {
        if (track.local_upload_owner_id == null || Number(track.local_upload_owner_id) !== Number(req.user.user_id)) {
          return res.status(404).json({ error: 'Local upload source not found for user' });
        }
      } else {
        const srcRows = await db.query(
          `SELECT external_track_id
           FROM Platform_Sources
           WHERE master_track_id = ? AND platform = ? AND is_available = TRUE`,
          [masterTrackId, sourceUsed]
        );
        if (!srcRows.length) {
          return res.status(404).json({ error: 'Playable source mismatch for track' });
        }
        if (externalId && !srcRows.some((r) => String(r.external_track_id) === externalId)) {
          return res.status(404).json({ error: 'External track ID mismatch for source' });
        }
      }
    } else {
      const historyRows = await db.query(
        `SELECT 1
         FROM Listening_History
         WHERE user_id = ? AND occurrence_id = ? AND source_used = ? AND external_id = ?
         LIMIT 1`,
        [req.user.user_id, occurrenceId, sourceUsed, externalId]
      );
      if (!historyRows.length) {
        const verified = await verifyLiveOfficialSource(sourceUsed, externalId, req.body?.canonical_url);
        if (!verified) {
          return res.status(404).json({ error: 'Playable live source could not be verified' });
        }
      }
    }

    const incoming = {
      outcome,
      sourceUsed,
      masterTrackId,
      externalId,
    };

    const existingRows = await db.query(
      `SELECT feedback_id, occurrence_id, outcome, source_used, master_track_id, external_id
       FROM Playback_Feedback
       WHERE user_id = ? AND occurrence_id = ?
       LIMIT 1`,
      [req.user.user_id, occurrenceId]
    );

    if (existingRows.length) {
      const existing = existingRows[0];
      if (feedbackMatchesExisting(existing, incoming)) {
        return res.status(200).json({
          feedback_id: existing.feedback_id,
          occurrence_id: existing.occurrence_id,
          outcome: existing.outcome,
          deduplicated: true,
        });
      }
      return res.status(409).json({
        error: 'Conflicting playback feedback already recorded for this occurrence',
        code: 'FEEDBACK_CONFLICT',
      });
    }

    let insertResult;
    try {
      insertResult = await db.query(
        `INSERT INTO Playback_Feedback
           (user_id, occurrence_id, outcome, source_used, master_track_id, external_id, measured_seconds, duration_seconds)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          req.user.user_id,
          occurrenceId,
          outcome,
          sourceUsed,
          masterTrackId,
          externalId,
          measuredSeconds,
          durationSeconds,
        ]
      );
    } catch (insertErr) {
      if (insertErr?.code === 'ER_DUP_ENTRY') {
        const dupRows = await db.query(
          `SELECT feedback_id, occurrence_id, outcome, source_used, master_track_id, external_id
           FROM Playback_Feedback
           WHERE user_id = ? AND occurrence_id = ?
           LIMIT 1`,
          [req.user.user_id, occurrenceId]
        );
        if (dupRows.length) {
          const existing = dupRows[0];
          if (feedbackMatchesExisting(existing, incoming)) {
            return res.status(200).json({
              feedback_id: existing.feedback_id,
              occurrence_id: existing.occurrence_id,
              outcome: existing.outcome,
              deduplicated: true,
            });
          }
          return res.status(409).json({
            error: 'Conflicting playback feedback already recorded for this occurrence',
            code: 'FEEDBACK_CONFLICT',
          });
        }
      }
      throw insertErr;
    }

    return res.status(201).json({
      feedback_id: insertResult.insertId,
      occurrence_id: occurrenceId,
      outcome,
      deduplicated: false,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
