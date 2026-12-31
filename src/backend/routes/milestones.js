const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { privateResponse, positiveInteger, decimalId, httpError } = require('../services/listeningHistoryService');
const { getMilestones } = require('../services/milestoneService');

const router = express.Router();

router.get('/', privateResponse, requireAuth, async (req, res, next) => {
  try {
    const limit = positiveInteger(req.query.limit, 50, 100);
    const { cursor } = req.query;
    if (cursor !== undefined && !decimalId(cursor)) throw httpError(400, 'Invalid cursor');
    return res.json(await getMilestones(req.user.user_id, limit, cursor));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
