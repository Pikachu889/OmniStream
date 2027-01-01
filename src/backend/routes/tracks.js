const express = require('express');
const db = require('../config/db');
const { optionalAuth, requireAuth } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimit');
const { recordAuditLog } = require('../services/operationalSafety');
const {
  streamCache,
  getStreamCacheKey,
  getStrictStreamCacheKey,
  invalidateTrackStreamCache,
} = require('../services/dsaRegistry');
const {
  MIN_FALLBACK_CONFIDENCE,
  buildPlaybackMetadata,
  verifyPlatformSourceRow,
  resolvePlaybackFallback,
  resolvePlaybackForPlatform,
  discoverPlaybackSources,
} = require('../services/playbackResolver');
const { privateResponse } = require('../services/listeningHistoryService');
const { UUID_RE, signSourceIntentToken } = require('../services/milestoneEvidenceService');

const router = express.Router();
const fallbackRateLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
const sourcesRateLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
const VALID_FALLBACK_REASONS = new Set(['source_unavailable', 'embed_error', 'load_timeout']);

async function canModifyTrackSources(user, trackId) {
  if (!user) return false;
  const rows = await db.query(
    `SELECT 1 FROM Users WHERE user_id = ? AND role = 'Admin' AND account_status = 'Active'
     UNION ALL
     SELECT 1 FROM Local_Uploads WHERE master_track_id = ? AND owner_id = ?
     UNION ALL
     SELECT 1 FROM Source_Provenance WHERE master_track_id = ? AND imported_by_user_id = ?
     LIMIT 1`,
    [user.user_id, trackId, user.user_id, trackId, user.user_id]
  );
  return rows.length > 0;
}

const VALID_PLATFORMS = new Set(['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload']);
const LIVE_RESOLVE_PLATFORMS = new Set(['Spotify', 'YouTube', 'SoundCloud']);

function parseOptionalUuid(raw) {
  if (raw === undefined || raw === null || raw === '') return { valid: true, value: null };
  if (typeof raw !== 'string') return { valid: false, value: null };
  const trimmed = raw.trim().toLowerCase();
  if (!UUID_RE.test(trimmed)) return { valid: false, value: null };
  return { valid: true, value: trimmed };
}

function parseOptionalPlatform(raw) {
  if (raw === undefined || raw === null || raw === '') return { valid: true, value: null };
  if (typeof raw !== 'string') return { valid: false, value: null };
  const trimmed = raw.trim();
  if (!VALID_PLATFORMS.has(trimmed)) return { valid: false, value: null };
  return { valid: true, value: trimmed };
}

function attachStreamSourceIntent(payload, { userId, occurrenceId, strict, fromPlatform, preferredPlatform }) {
  const out = { ...payload };
  if (!userId || !occurrenceId) return out;
  if (strict && fromPlatform && fromPlatform !== out.platform) {
    const token = signSourceIntentToken({
      kind: 'manual_switch',
      userId,
      occurrenceId,
      masterTrackId: out.master_track_id ?? null,
      provider: out.platform,
      externalId: out.external_track_id || null,
      fromProvider: fromPlatform,
    });
    if (token) out.source_intent_token = token;
  } else if (!strict && out.fallback_triggered === true) {
    const token = signSourceIntentToken({
      kind: 'fallback_rescue',
      userId,
      occurrenceId,
      masterTrackId: out.master_track_id ?? null,
      provider: out.platform,
      externalId: out.external_track_id || null,
      fromProvider: preferredPlatform || 'unknown',
    });
    if (token) out.source_intent_token = token;
  }
  return out;
}

router.post('/playback/sources', privateResponse, sourcesRateLimiter, optionalAuth, async (req, res, next) => {
  try {
    const { master_track_id, track } = req.body || {};
    const hasMasterId = master_track_id !== undefined && master_track_id !== null;
    const hasTrack = track !== undefined && track !== null;

    if (!hasMasterId && !hasTrack) {
      return res.status(400).json({ error: 'Either master_track_id or a valid track object is required' });
    }
    if (hasMasterId && hasTrack) {
      return res.status(400).json({ error: 'Provide either master_track_id or track, not both' });
    }

    let parsedMasterTrackId = null;
    let normalizedTrack = null;

    if (hasMasterId) {
      const id = Number(master_track_id);
      if (typeof master_track_id === 'boolean' || !Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'master_track_id must be a positive integer' });
      }
      parsedMasterTrackId = id;
    } else {
      if (typeof track !== 'object' || Array.isArray(track)) {
        return res.status(400).json({ error: 'A valid track object is required' });
      }
      const title = typeof track.title === 'string' ? track.title.trim() : '';
      if (!title || title.length > 255) {
        return res.status(400).json({ error: 'track.title is required and must be 1-255 characters' });
      }
      if (
        track.artists !== undefined &&
        track.artists !== null &&
        typeof track.artists !== 'string' &&
        (!Array.isArray(track.artists) || track.artists.length > 30 || track.artists.some((a) => typeof a !== 'string' || a.length > 255))
      ) {
        return res.status(400).json({ error: 'track.artists must be a string or array of strings' });
      }
      if (typeof track.artists === 'string' && track.artists.length > 500) {
        return res.status(400).json({ error: 'track.artists string is too long' });
      }
      const durationMs =
        track.duration_ms === undefined || track.duration_ms === null ? 0 : Number(track.duration_ms);
      if (typeof track.duration_ms === 'boolean' || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 86_400_000) {
        return res.status(400).json({ error: 'track.duration_ms must be a non-negative number' });
      }
      if (
        track.isrc !== undefined &&
        track.isrc !== null &&
        (typeof track.isrc !== 'string' || track.isrc.trim().length > 20)
      ) {
        return res.status(400).json({ error: 'track.isrc must be a string up to 20 characters' });
      }
      let provider = null;
      if (track.provider !== undefined && track.provider !== null && track.provider !== '') {
        if (typeof track.provider !== 'string' || !LIVE_RESOLVE_PLATFORMS.has(track.provider.trim())) {
          return res.status(400).json({ error: 'track.provider must be Spotify, YouTube, or SoundCloud' });
        }
        provider = track.provider.trim();
      }
      let externalId = null;
      if (track.external_id !== undefined && track.external_id !== null && track.external_id !== '') {
        if (typeof track.external_id !== 'string' || track.external_id.trim().length > 255) {
          return res.status(400).json({ error: 'track.external_id must be a string up to 255 characters' });
        }
        externalId = track.external_id.trim();
      }
      let canonicalUrl = null;
      if (track.canonical_url !== undefined && track.canonical_url !== null && track.canonical_url !== '') {
        if (typeof track.canonical_url !== 'string' || track.canonical_url.trim().length > 1024) {
          return res.status(400).json({ error: 'track.canonical_url must be a valid HTTPS URL' });
        }
        const trimmedUrl = track.canonical_url.trim();
        try {
          const parsedUrl = new URL(trimmedUrl);
          if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
            return res.status(400).json({ error: 'track.canonical_url must be a valid HTTPS URL' });
          }
        } catch {
          return res.status(400).json({ error: 'track.canonical_url must be a valid HTTPS URL' });
        }
        canonicalUrl = trimmedUrl;
      }

      normalizedTrack = {
        title,
        artists: track.artists ?? [],
        duration_ms: durationMs,
        isrc: track.isrc ? track.isrc.trim() : null,
        provider,
        external_id: externalId,
        canonical_url: canonicalUrl,
      };
    }

    const result = await discoverPlaybackSources({
      masterTrackId: parsedMasterTrackId,
      track: normalizedTrack,
      userId: req.user?.user_id || null,
    });

    if (!result.found) {
      return res.status(404).json({ error: 'Track not found', code: 'TRACK_NOT_FOUND' });
    }

    return res.json(result.data);
  } catch (err) {
    next(err);
  }
});

router.post('/playback/resolve', fallbackRateLimiter, optionalAuth, async (req, res, next) => {
  try {
    const { track, platform, occurrence_id, from_platform } = req.body || {};
    if (!LIVE_RESOLVE_PLATFORMS.has(platform)) {
      return res.status(400).json({ error: 'platform must be Spotify, YouTube, or SoundCloud' });
    }
    const parsedOcc = parseOptionalUuid(occurrence_id);
    if (!parsedOcc.valid) {
      return res.status(400).json({ error: 'occurrence_id must be a valid UUID' });
    }
    const parsedFrom = parseOptionalPlatform(from_platform);
    if (!parsedFrom.valid) {
      return res.status(400).json({ error: 'from_platform must be a valid platform' });
    }
    if (!track || typeof track !== 'object' || Array.isArray(track)) {
      return res.status(400).json({ error: 'A valid track object is required' });
    }
    const title = typeof track.title === 'string' ? track.title.trim() : '';
    if (!title || title.length > 255) {
      return res.status(400).json({ error: 'track.title is required and must be 1-255 characters' });
    }
    if (
      track.artists !== undefined &&
      track.artists !== null &&
      typeof track.artists !== 'string' &&
      (!Array.isArray(track.artists) || track.artists.some((a) => typeof a !== 'string'))
    ) {
      return res.status(400).json({ error: 'track.artists must be a string or array of strings' });
    }
    const durationMs =
      track.duration_ms === undefined || track.duration_ms === null ? 0 : Number(track.duration_ms);
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      return res.status(400).json({ error: 'track.duration_ms must be a non-negative number' });
    }
    if (
      track.isrc !== undefined &&
      track.isrc !== null &&
      (typeof track.isrc !== 'string' || track.isrc.trim().length > 20)
    ) {
      return res.status(400).json({ error: 'track.isrc must be a string up to 20 characters' });
    }

    const resolved = await resolvePlaybackForPlatform({
      track: {
        title,
        artists: track.artists ?? [],
        duration_ms: durationMs,
        isrc: track.isrc ? track.isrc.trim() : null,
      },
      platform,
      userId: req.user?.user_id || null,
    });

    if (!resolved) {
      return res.status(404).json({
        error: `No verified ${platform} source available for this track`,
        code: 'REQUESTED_SOURCE_UNAVAILABLE',
        requested_platform: platform,
      });
    }

    const out = { ...resolved };
    if (req.user?.user_id && parsedOcc.value && parsedFrom.value && parsedFrom.value !== out.platform) {
      const token = signSourceIntentToken({
        kind: 'manual_switch',
        userId: req.user.user_id,
        occurrenceId: parsedOcc.value,
        masterTrackId: null,
        provider: out.platform,
        externalId: out.external_track_id || null,
        fromProvider: parsedFrom.value,
      });
      if (token) out.source_intent_token = token;
    }

    return res.json(out);
  } catch (err) {
    next(err);
  }
});

router.post('/playback/fallback', fallbackRateLimiter, optionalAuth, async (req, res, next) => {
  try {
    const {
      master_track_id,
      track,
      failed_platform = null,
      failed_external_track_id,
      excluded_platforms,
      reason,
      occurrence_id,
    } = req.body || {};

    const parsedOcc = parseOptionalUuid(occurrence_id);
    if (!parsedOcc.valid) {
      return res.status(400).json({ error: 'occurrence_id must be a valid UUID' });
    }

    if (!VALID_FALLBACK_REASONS.has(reason)) {
      return res.status(400).json({
        error: 'reason must be source_unavailable, embed_error, or load_timeout',
      });
    }
    if (failed_platform !== null && !VALID_PLATFORMS.has(failed_platform)) {
      return res.status(400).json({
        error: 'failed_platform must be Spotify, YouTube, SoundCloud, Local_Upload, or null',
      });
    }
    if (failed_platform === null && reason !== 'source_unavailable') {
      return res.status(400).json({ error: 'The failed platform is required for a playback error' });
    }
    if (
      failed_external_track_id !== undefined &&
      failed_external_track_id !== null &&
      (typeof failed_external_track_id !== 'string' || failed_external_track_id.trim().length > 255)
    ) {
      return res.status(400).json({ error: 'failed_external_track_id must be a string up to 255 characters' });
    }
    if (excluded_platforms !== undefined) {
      if (
        !Array.isArray(excluded_platforms) ||
        excluded_platforms.length > 10 ||
        excluded_platforms.some((p) => !VALID_PLATFORMS.has(p))
      ) {
        return res.status(400).json({ error: 'excluded_platforms must be an array of valid platforms' });
      }
    }

    let parsedMasterTrackId = null;
    let normalizedLiveTrack = null;

    if (master_track_id !== undefined && master_track_id !== null) {
      const id = Number(master_track_id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'master_track_id must be a positive integer' });
      }
      parsedMasterTrackId = id;
    } else if (track && typeof track === 'object' && !Array.isArray(track)) {
      if (failed_platform === null) {
        return res.status(400).json({ error: 'A failed platform is required for live tracks' });
      }
      const title = typeof track.title === 'string' ? track.title.trim() : '';
      if (!title || title.length > 255) {
        return res.status(400).json({ error: 'track.title is required and must be 1-255 characters' });
      }
      if (
        track.artists !== undefined &&
        track.artists !== null &&
        typeof track.artists !== 'string' &&
        (!Array.isArray(track.artists) || track.artists.some((a) => typeof a !== 'string'))
      ) {
        return res.status(400).json({ error: 'track.artists must be a string or array of strings' });
      }
      const durationMs =
        track.duration_ms === undefined || track.duration_ms === null ? 0 : Number(track.duration_ms);
      if (!Number.isFinite(durationMs) || durationMs < 0) {
        return res.status(400).json({ error: 'track.duration_ms must be a non-negative number' });
      }
      if (
        track.isrc !== undefined &&
        track.isrc !== null &&
        (typeof track.isrc !== 'string' || track.isrc.trim().length > 20)
      ) {
        return res.status(400).json({ error: 'track.isrc must be a string up to 20 characters' });
      }
      normalizedLiveTrack = {
        title,
        artists: track.artists ?? [],
        duration_ms: durationMs,
        isrc: track.isrc ? track.isrc.trim() : null,
      };
    } else {
      return res.status(400).json({ error: 'Either master_track_id or a valid track object is required' });
    }

    const resolved = await resolvePlaybackFallback({
      masterTrackId: parsedMasterTrackId,
      track: normalizedLiveTrack,
      failedPlatform: failed_platform,
      failedExternalTrackId: failed_external_track_id ?? null,
      excludedPlatforms: excluded_platforms || [],
      reason,
      userId: req.user?.user_id || null,
    });

    if (!resolved) {
      return res.status(404).json({
        error: 'No safe playback fallback found for this track',
        code: 'NO_PLAYBACK_FALLBACK',
      });
    }

    const out = { ...resolved };
    if (req.user?.user_id && parsedOcc.value && out.fallback_triggered === true) {
      const token = signSourceIntentToken({
        kind: 'fallback_rescue',
        userId: req.user.user_id,
        occurrenceId: parsedOcc.value,
        masterTrackId: out.master_track_id ?? null,
        provider: out.platform,
        externalId: out.external_track_id || null,
        fromProvider: failed_platform || 'auto',
      });
      if (token) out.source_intent_token = token;
    }

    return res.json(out);
  } catch (err) {
    next(err);
  }
});

router.get('/', requireAuth, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const rows = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.total_plays, mt.is_demo,
              g.genre_name, al.title AS album_title,
              COALESCE(al.cover_art_url, MAX(mt.artwork_url)) AS cover_art_url,
              COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.image_url END), MAX(a.image_url)) AS artist_image_url,
              COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.name END), MAX(a.name)) AS primary_artist_name,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
              COUNT(DISTINCT CASE WHEN ps.is_available = TRUE THEN ps.source_id END) AS available_sources,
              GROUP_CONCAT(DISTINCT CONCAT(ip.provider, ': ', COALESCE(ip.external_playlist_title, ip.source_type))
                ORDER BY ip.imported_at DESC SEPARATOR ' · ') AS import_origins
       FROM User_Saved_Tracks ust
       INNER JOIN Master_Tracks mt ON mt.master_track_id = ust.master_track_id
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Albums al ON al.album_id = mt.album_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       LEFT JOIN Platform_Sources ps ON ps.master_track_id = mt.master_track_id
       LEFT JOIN User_Import_Entries ip
         ON ip.user_id = ust.user_id AND ip.master_track_id = ust.master_track_id
       WHERE ust.user_id = ? AND mt.status = 'Active' AND mt.is_demo = FALSE
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.total_plays, mt.is_demo,
                g.genre_name, al.title, al.cover_art_url
       ORDER BY ust.saved_at DESC, mt.master_track_id DESC
       LIMIT ?`,
      [req.user.user_id, limit]
    );
    return res.json({ tracks: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/saved', requireAuth, async (req, res, next) => {
  try {
    const scope = req.query.scope === 'all' ? 'all' : 'saved';
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200);
    const rows = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.total_plays, mt.is_demo,
              g.genre_name, al.title AS album_title,
              COALESCE(al.cover_art_url, MAX(mt.artwork_url)) AS cover_art_url,
              COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.image_url END), MAX(a.image_url)) AS artist_image_url,
              COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.name END), MAX(a.name)) AS primary_artist_name,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
              COUNT(DISTINCT CASE WHEN ps.is_available = TRUE THEN ps.source_id END) AS available_sources,
              EXISTS(SELECT 1 FROM User_Saved_Tracks saved
                     WHERE saved.user_id = ? AND saved.master_track_id = mt.master_track_id) AS is_saved,
              GROUP_CONCAT(DISTINCT CONCAT(ip.provider, ': ', COALESCE(ip.external_playlist_title, ip.source_type))
                ORDER BY ip.imported_at DESC SEPARATOR ' · ') AS import_origins
       FROM Master_Tracks mt
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Albums al ON al.album_id = mt.album_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       LEFT JOIN Platform_Sources ps ON ps.master_track_id = mt.master_track_id
       LEFT JOIN User_Import_Entries ip
         ON ip.user_id = ? AND ip.master_track_id = mt.master_track_id
       WHERE mt.status = 'Active' AND mt.is_demo = FALSE
         AND (
           EXISTS(SELECT 1 FROM User_Saved_Tracks saved
                  WHERE saved.user_id = ? AND saved.master_track_id = mt.master_track_id)
           OR (? = 'all' AND EXISTS (
             SELECT 1 FROM Playlist_Tracks pt
             INNER JOIN Playlists p ON p.playlist_id = pt.playlist_id
             LEFT JOIN Playlist_Collaborators pc
               ON pc.playlist_id = p.playlist_id AND pc.user_id = ?
             WHERE pt.master_track_id = mt.master_track_id
               AND (p.owner_id = ? OR pc.user_id IS NOT NULL)
           ))
         )
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.total_plays, mt.is_demo,
                g.genre_name, al.title, al.cover_art_url
       ORDER BY mt.title ASC
       LIMIT ?`,
      [req.user.user_id, req.user.user_id, req.user.user_id, scope, req.user.user_id, req.user.user_id, limit]
    );
    return res.json({ tracks: rows, scope });
  } catch (err) {
    next(err);
  }
});

router.delete('/saved/:trackId', requireAuth, async (req, res, next) => {
  try {
    const trackId = Number(req.params.trackId);
    if (!Number.isInteger(trackId) || trackId <= 0) {
      return res.status(400).json({ error: 'Invalid track id' });
    }
    const result = await db.query(
      `DELETE FROM User_Saved_Tracks WHERE user_id = ? AND master_track_id = ?`,
      [req.user.user_id, trackId]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Saved track not found' });
    return res.json({ removed: true, master_track_id: trackId });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/sources', requireAuth, async (req, res, next) => {
  try {
    const trackId = Number(req.params.id);
    if (!Number.isInteger(trackId) || trackId <= 0) {
      return res.status(400).json({ error: 'Invalid track id' });
    }
    const rows = await db.query(
      `SELECT source_id, master_track_id, platform, external_track_id,
              stream_uri AS canonical_url, is_available, last_verified_at
       FROM Platform_Sources WHERE master_track_id = ? ORDER BY source_id ASC`,
      [trackId]
    );
    return res.json({ master_track_id: trackId, sources: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/stream', optionalAuth, async (req, res, next) => {
  try {
    const trackId = Number(req.params.id);
    if (!Number.isInteger(trackId) || trackId <= 0) {
      return res.status(400).json({ error: 'Invalid track id' });
    }

    const preferredPlatform = req.query.platform ? String(req.query.platform) : '';
    if (preferredPlatform && !VALID_PLATFORMS.has(preferredPlatform)) {
      return res.status(400).json({ error: 'Invalid platform parameter' });
    }

    const parsedOcc = parseOptionalUuid(req.query.occurrence_id);
    if (!parsedOcc.valid) {
      return res.status(400).json({ error: 'Invalid occurrence_id parameter' });
    }
    const parsedFrom = parseOptionalPlatform(req.query.from_platform);
    if (!parsedFrom.valid) {
      return res.status(400).json({ error: 'Invalid from_platform parameter' });
    }

    const strict = req.query.strict === '1' || req.query.strict === 'true';
    const intentCtx = {
      userId: req.user?.user_id || null,
      occurrenceId: parsedOcc.value,
      strict,
      fromPlatform: parsedFrom.value,
      preferredPlatform,
    };

    if (strict) {
      if (!preferredPlatform) {
        return res.status(400).json({ error: 'A valid platform parameter is required when strict=1' });
      }
      const userScope = req.user?.user_id ? String(req.user.user_id) : 'anon';
      const strictCacheKey = getStrictStreamCacheKey(trackId, preferredPlatform, userScope);
      const cachedStrict = streamCache.get(strictCacheKey);
      if (cachedStrict) {
        return res.json(attachStreamSourceIntent({ ...cachedStrict, cached: true }, intentCtx));
      }

      const rows = await db.query(
        `SELECT ps.source_id, ps.master_track_id, ps.platform, ps.external_track_id, ps.stream_uri,
                ps.is_available, mt.status, mt.is_demo,
                (
                  SELECT lu.owner_id
                  FROM Local_Uploads lu
                  WHERE lu.source_id = ps.source_id OR lu.master_track_id = ps.master_track_id
                  LIMIT 1
                ) AS local_upload_owner_id
         FROM Platform_Sources ps
         INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
         WHERE ps.master_track_id = ?
           AND ps.platform = ?
         ORDER BY ps.is_available DESC, ps.source_id ASC
         LIMIT 1`,
        [trackId, preferredPlatform]
      );
      const row = rows[0];

      if (row) {
        if (row.status !== 'Active' || Boolean(row.is_demo) || !Boolean(row.is_available)) {
          return res.status(404).json({
            error: `Requested ${preferredPlatform} source is unavailable for this track`,
            code: 'REQUESTED_SOURCE_UNAVAILABLE',
            requested_platform: preferredPlatform,
          });
        }
        if (row.platform === 'Local_Upload') {
          if (!req.user || row.local_upload_owner_id == null || Number(row.local_upload_owner_id) !== Number(req.user.user_id)) {
            return res.status(404).json({
              error: `Requested ${preferredPlatform} source is unavailable for this track`,
              code: 'REQUESTED_SOURCE_UNAVAILABLE',
              requested_platform: preferredPlatform,
            });
          }
        }

        const playbackMeta = buildPlaybackMetadata(row);
        const payload = {
          source_id: row.source_id,
          master_track_id: row.master_track_id,
          platform: row.platform,
          external_track_id: row.external_track_id,
          stream_uri: row.stream_uri,
          ...playbackMeta,
          fallback_triggered: false,
          match_confidence: 100.0,
          requested_source_id: row.source_id,
          requested_platform: preferredPlatform,
          cached: false,
        };
        streamCache.put(strictCacheKey, payload);
        return res.json(attachStreamSourceIntent(payload, intentCtx));
      }

      // No Platform_Sources row for (trackId, preferredPlatform): dynamically resolve for allowlisted external providers
      if (LIVE_RESOLVE_PLATFORMS.has(preferredPlatform)) {
        const trackRows = await db.query(
          `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.status, mt.is_demo,
                  (
                    SELECT GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ')
                    FROM Track_Artists ta
                    INNER JOIN Artists a ON a.artist_id = ta.artist_id
                    WHERE ta.master_track_id = mt.master_track_id
                  ) AS artists,
                  (
                    SELECT MAX(lu.owner_id)
                    FROM Local_Uploads lu
                    WHERE lu.master_track_id = mt.master_track_id
                  ) AS local_upload_owner_id
           FROM Master_Tracks mt
           WHERE mt.master_track_id = ?
           LIMIT 1`,
          [trackId]
        );
        const trackRow = trackRows[0];
        if (
          trackRow
          && trackRow.status === 'Active'
          && !Boolean(trackRow.is_demo)
          && trackRow.local_upload_owner_id == null
        ) {
          const canonicalMeta = {
            title: trackRow.title || '',
            artists: trackRow.artists || '',
            duration_ms: (Number(trackRow.duration_seconds) || 0) * 1000,
            isrc: trackRow.isrc_code || null,
          };
          const resolved = await resolvePlaybackForPlatform({
            track: canonicalMeta,
            platform: preferredPlatform,
            userId: req.user?.user_id || null,
          });
          if (resolved && resolved.embed_valid === true) {
            const payload = {
              source_id: null,
              master_track_id: trackId,
              platform: preferredPlatform,
              external_track_id: resolved.external_track_id,
              stream_uri: resolved.stream_uri,
              adapter_type: resolved.adapter_type,
              canonical_url: resolved.canonical_url,
              embed_url: resolved.embed_url,
              embed_valid: resolved.embed_valid,
              fallback_triggered: false,
              match_confidence: resolved.match_confidence,
              requested_source_id: null,
              requested_platform: preferredPlatform,
              cached: false,
              resolved_dynamically: true,
            };
            streamCache.put(strictCacheKey, payload);
            return res.json(attachStreamSourceIntent(payload, intentCtx));
          }
        }
      }

      return res.status(404).json({
        error: `Requested ${preferredPlatform} source is unavailable for this track`,
        code: 'REQUESTED_SOURCE_UNAVAILABLE',
        requested_platform: preferredPlatform,
      });
    }

    const cacheKey = getStreamCacheKey(trackId, preferredPlatform);
    const cached = streamCache.get(cacheKey);
    if (cached) {
      return res.json(attachStreamSourceIntent({ ...cached, cached: true }, intentCtx));
    }

    const [resultSets] = await db.getPool().query('CALL sp_resolve_track_stream(?, ?)', [
      trackId,
      preferredPlatform || null,
    ]);
    const rows = Array.isArray(resultSets) && Array.isArray(resultSets[0])
      ? resultSets[0]
      : resultSets;

    const resolved = rows && rows[0];
    if (!resolved) {
      return res.status(404).json({ error: 'No available stream source for this track' });
    }

    if (resolved.platform === 'Local_Upload') {
      const uploadRows = await db.query(
        `SELECT owner_id FROM Local_Uploads WHERE source_id = ? OR master_track_id = ? LIMIT 1`,
        [resolved.source_id, resolved.master_track_id]
      );
      if (!req.user || !uploadRows.length || Number(uploadRows[0].owner_id) !== Number(req.user.user_id)) {
        return res.status(404).json({ error: 'No available stream source for this track' });
      }
    }

    const fallbackTriggered = Boolean(resolved.fallback_triggered);
    let matchConfidence = 100.0;

    if (fallbackTriggered && resolved.requested_source_id) {
      const fbRows = await db.query(
        `SELECT match_confidence
         FROM Track_Fallbacks
         WHERE primary_source_id = ? AND backup_source_id = ?
         LIMIT 1`,
        [resolved.requested_source_id, resolved.source_id]
      );
      if (fbRows.length > 0) {
        matchConfidence = Number(fbRows[0].match_confidence);
        if (matchConfidence < MIN_FALLBACK_CONFIDENCE) {
          return res.status(409).json({
            error: `Fallback source confidence (${matchConfidence}%) is below required threshold (${MIN_FALLBACK_CONFIDENCE}%)`,
          });
        }
      }
    }

    const playbackMeta = buildPlaybackMetadata(resolved);

    const payload = {
      source_id: resolved.source_id,
      master_track_id: resolved.master_track_id,
      platform: resolved.platform,
      external_track_id: resolved.external_track_id,
      stream_uri: resolved.stream_uri,
      ...playbackMeta,
      fallback_triggered: fallbackTriggered,
      match_confidence: matchConfidence,
      requested_source_id: resolved.requested_source_id || null,
      cached: false,
    };

    if (resolved.platform !== 'Local_Upload') {
      streamCache.put(cacheKey, payload);
    }
    return res.json(attachStreamSourceIntent(payload, intentCtx));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/verify', requireAuth, async (req, res, next) => {
  try {
    const trackId = Number(req.params.id);
    if (!Number.isInteger(trackId) || trackId <= 0) {
      return res.status(400).json({ error: 'Invalid track id' });
    }
    if (!(await canModifyTrackSources(req.user, trackId))) {
      await recordAuditLog({
        userId: req.user.user_id,
        action: 'verify_track_sources',
        resourceType: 'Master_Tracks',
        resourceId: trackId,
        outcome: 'Denied',
      });
      return res.status(403).json({ error: 'Forbidden: you do not own this track' });
    }

    const sources = await db.query(
      `SELECT source_id, master_track_id, platform, external_track_id, stream_uri, is_available, last_verified_at
       FROM Platform_Sources
       WHERE master_track_id = ?
       ORDER BY source_id ASC`,
      [trackId]
    );

    if (!sources.length) {
      return res.status(404).json({ error: 'No platform sources found for track' });
    }

    const results = [];
    for (const src of sources) {
      let report;
      try {
        report = await verifyPlatformSourceRow(src);
      } catch (err) {
        report = {
          source_id: src.source_id,
          platform: src.platform,
          playable: false,
          reason: err.message || 'Verification failed',
          canonical_url: null,
          embed_url: null,
          checked_at: new Date().toISOString(),
        };
      }

      await db.query(
        `UPDATE Platform_Sources
         SET is_available = ?, verification_status = ?, last_verified_at = NOW()
         WHERE source_id = ? AND master_track_id = ?`,
        [report.playable, report.playable ? 'Verified' : 'Unavailable', src.source_id, trackId]
      );
      results.push(report);
    }

    invalidateTrackStreamCache(trackId);
    return res.json({ master_track_id: trackId, sources: results });
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/sources/:sourceId/availability', requireAuth, async (req, res, next) => {
  try {
    const trackId = Number(req.params.id);
    const sourceId = Number(req.params.sourceId);
    const { is_available } = req.body || {};

    if (!Number.isInteger(trackId) || trackId <= 0 || !Number.isInteger(sourceId) || sourceId <= 0) {
      return res.status(400).json({ error: 'Invalid track or source id' });
    }
    if (!(await canModifyTrackSources(req.user, trackId))) {
      await recordAuditLog({
        userId: req.user.user_id,
        action: 'update_source_availability',
        resourceType: 'Platform_Sources',
        resourceId: sourceId,
        outcome: 'Denied',
      });
      return res.status(403).json({ error: 'Forbidden: you do not own this source' });
    }
    if (typeof is_available !== 'boolean') {
      return res.status(400).json({ error: 'is_available must be a boolean' });
    }

    const result = await db.query(
      `UPDATE Platform_Sources
       SET is_available = ?, verification_status = ?, last_verified_at = NOW()
       WHERE source_id = ? AND master_track_id = ?`,
      [is_available, is_available ? 'Unverified' : 'Unavailable', sourceId, trackId]
    );

    if (!result.affectedRows) {
      return res.status(404).json({ error: 'Platform source not found for track' });
    }

    invalidateTrackStreamCache(trackId);
    return res.json({ master_track_id: trackId, source_id: sourceId, is_available });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
