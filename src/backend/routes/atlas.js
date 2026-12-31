const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { privateResponse } = require('../services/listeningHistoryService');
const { getAtlas } = require('../services/atlasService');

const router = express.Router();

router.get('/', privateResponse, requireAuth, async (req, res, next) => {
  try {
    return res.json(await getAtlas(req.user.user_id, req.query));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
