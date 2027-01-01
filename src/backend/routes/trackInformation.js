const express = require('express');
const db = require('../config/db');
const { optionalAuth } = require('../middleware/auth');
const {
  getTrackCredits,
  getTrackLyrics,
} = require('../services/trackInformationService');
const { recordContentViewEvidence } = require('../services/milestoneEvidenceService');
const { newMilestones } = require('../services/milestoneService');

const router = express.Router();

function isValidCreditsContent(body) {
  if (!body || (body.status !== 'complete' && body.status !== 'partial')) return false;
  return (Array.isArray(body.credits) && body.credits.length > 0) || Boolean(body.release);
}

function isValidLyricsContent(body) {
  if (!body) return false;
  if (body.status === 'synced') return Array.isArray(body.lines) && body.lines.length > 0;
  if (body.status === 'plain') return typeof body.text === 'string' && body.text.trim().length > 0;
  if (body.status === 'instrumental') return Boolean(body.source?.provider);
  if (body.status === 'link_only') {
    return typeof body.source?.url === 'string' && body.source.url.startsWith('https://');
  }
  return false;
}

async function resolveNormalizedTrackIdentity(kind, id, creditsTrack = null) {
  if (creditsTrack?.master_track_id != null && Number.isInteger(Number(creditsTrack.master_track_id))) {
    const mtId = Number(creditsTrack.master_track_id);
    return {
      normalizedTrackKey: `mt:${mtId}`,
      masterTrackId: mtId,
      provider: creditsTrack.provider || null,
      externalId: creditsTrack.external_id || null,
    };
  }
  if (kind === 'local') {
    const mtId = Number(id);
    return {
      normalizedTrackKey: `mt:${mtId}`,
      masterTrackId: mtId,
      provider: null,
      externalId: null,
    };
  }
  try {
    const rows = await db.query(
      `SELECT ps.master_track_id
       FROM Platform_Sources ps
       INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
       WHERE ps.platform = ? AND ps.external_track_id = ? AND BINARY ps.external_track_id = BINARY ?
         AND mt.status = 'Active' AND mt.is_demo = FALSE
       LIMIT 1`,
      [kind, id, id]
    );
    if (rows.length && Number.isInteger(Number(rows[0].master_track_id))) {
      const mtId = Number(rows[0].master_track_id);
      return {
        normalizedTrackKey: `mt:${mtId}`,
        masterTrackId: mtId,
        provider: kind,
        externalId: id,
      };
    }
  } catch {
    // Fall back to provider:external_id identity
  }
  return {
    normalizedTrackKey: `${kind}:${id}`,
    masterTrackId: null,
    provider: kind,
    externalId: id,
  };
}

router.get('/:kind/:id/credits', optionalAuth, async (req, res, next) => {
  try {
    const recordView = Boolean(req.user?.user_id && req.query.record_view === '1');
    if (recordView) {
      res.setHeader('Cache-Control', 'private, no-store');
    }

    const result = await getTrackCredits({
      kind: req.params.kind,
      id: req.params.id,
      userId: req.user?.user_id || null,
    });
    if (req.user || result.body?.track?.is_local_upload) {
      res.setHeader('Cache-Control', 'private, no-store');
    }

    if (recordView && result.statusCode === 200 && isValidCreditsContent(result.body)) {
      const identity = await resolveNormalizedTrackIdentity(req.params.kind, req.params.id, result.body.track);
      const inserted = await recordContentViewEvidence({
        userId: req.user.user_id,
        contentKind: 'credits',
        normalizedTrackKey: identity.normalizedTrackKey,
        masterTrackId: identity.masterTrackId,
        provider: identity.provider,
        externalId: identity.externalId,
        contentStatus: result.body.status,
      });
      const awarded = inserted ? await newMilestones(req.user.user_id) : [];
      return res.status(200).json({ ...result.body, new_milestones: awarded });
    }

    return res.status(result.statusCode).json(result.body);
  } catch (err) {
    next(err);
  }
});

router.get('/:kind/:id/lyrics', optionalAuth, async (req, res, next) => {
  try {
    const recordView = Boolean(req.user?.user_id && req.query.record_view === '1');
    if (recordView) {
      res.setHeader('Cache-Control', 'private, no-store');
    }

    const result = await getTrackLyrics({
      kind: req.params.kind,
      id: req.params.id,
      userId: req.user?.user_id || null,
    });

    if (recordView && result.statusCode === 200 && isValidLyricsContent(result.body)) {
      const identity = await resolveNormalizedTrackIdentity(req.params.kind, req.params.id);
      const inserted = await recordContentViewEvidence({
        userId: req.user.user_id,
        contentKind: 'lyrics',
        normalizedTrackKey: identity.normalizedTrackKey,
        masterTrackId: identity.masterTrackId,
        provider: identity.provider,
        externalId: identity.externalId,
        contentStatus: result.body.status,
      });
      const awarded = inserted ? await newMilestones(req.user.user_id) : [];
      return res.status(200).json({ ...result.body, new_milestones: awarded });
    }

    return res.status(result.statusCode).json(result.body);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
