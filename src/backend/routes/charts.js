const express = require('express');
const { optionalAuth } = require('../middleware/auth');
const { getCharts } = require('../services/chartService');

const router = express.Router();

router.get('/', optionalAuth, async (req, res, next) => {
  try {
    const result = await getCharts({
      region: req.query.region,
      timeframe: req.query.timeframe,
    });
    return res.status(result.statusCode).json(result.body);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
