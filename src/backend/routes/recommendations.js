const express = require('express');
const { optionalAuth } = require('../middleware/auth');
const { getRecommendations } = require('../services/recommendationService');
const { signContextGrant } = require('../services/milestoneEvidenceService');

const router = express.Router();

function attachRecommendationGrants(data, userId) {
  if (!data || !userId) return data;
  const grantFor = (item) => {
    const track = item?.track;
    if (!track) return { ...item };
    const token = signContextGrant({
      contextKind: 'recommendation',
      userId,
      masterTrackId: track.master_track_id ?? null,
      provider: track.provider ?? null,
      externalId: track.external_id ?? null,
    });
    return token ? { ...item, context_grant: token } : { ...item };
  };

  return {
    ...data,
    shelves: Array.isArray(data.shelves)
      ? data.shelves.map((shelf) => ({
        ...shelf,
        items: Array.isArray(shelf.items) ? shelf.items.map(grantFor) : [],
      }))
      : [],
    autoQueue: Array.isArray(data.autoQueue) ? data.autoQueue.map(grantFor) : [],
  };
}

router.get('/', optionalAuth, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    const data = await getRecommendations({
      userId: req.user?.user_id || null,
      limit: req.query.limit,
    });
    const body = req.user?.user_id ? attachRecommendationGrants(data, req.user.user_id) : data;
    return res.json(body);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
