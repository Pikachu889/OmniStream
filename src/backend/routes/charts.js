const express = require('express');
const { optionalAuth } = require('../middleware/auth');
const { getCharts } = require('../services/chartService');
const { signContextGrant } = require('../services/milestoneEvidenceService');

const router = express.Router();

function attachChartGrants(body, userId) {
  if (!body || !userId) return body;
  return {
    ...body,
    panels: Array.isArray(body.panels)
      ? body.panels.map((panel) => ({
        ...panel,
        items: Array.isArray(panel.items)
          ? panel.items.map((item) => {
            const track = item?.track;
            if (!track || track.playable === false) return { ...item };
            const token = signContextGrant({
              contextKind: 'chart',
              userId,
              masterTrackId: track.master_track_id ?? null,
              provider: track.provider || panel.provider || null,
              externalId: track.external_id ?? null,
            });
            return token ? { ...item, context_grant: token } : { ...item };
          })
          : [],
      }))
      : [],
  };
}

router.get('/', optionalAuth, async (req, res, next) => {
  try {
    res.vary('Authorization');
    const result = await getCharts({
      region: req.query.region,
      timeframe: req.query.timeframe,
    });
    if (result.statusCode === 200 && req.user?.user_id) {
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(200).json(attachChartGrants(result.body, req.user.user_id));
    }
    return res.status(result.statusCode).json(result.body);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
