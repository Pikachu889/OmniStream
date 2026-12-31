const express = require('express');
const { optionalAuth } = require('../middleware/auth');
const { getRecommendations } = require('../services/recommendationService');

const router = express.Router();

router.get('/', optionalAuth, async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    const data = await getRecommendations({
      userId: req.user?.user_id || null,
      limit: req.query.limit,
    });
    return res.json(data);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
