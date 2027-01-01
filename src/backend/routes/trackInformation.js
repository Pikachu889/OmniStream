const express = require('express');
const { optionalAuth } = require('../middleware/auth');
const {
  getTrackCredits,
  getTrackLyrics,
} = require('../services/trackInformationService');

const router = express.Router();

router.get('/:kind/:id/credits', optionalAuth, async (req, res, next) => {
  try {
    const result = await getTrackCredits({
      kind: req.params.kind,
      id: req.params.id,
      userId: req.user?.user_id || null,
    });
    if (req.user || result.body?.track?.is_local_upload) {
      res.setHeader('Cache-Control', 'private, no-store');
    }
    return res.status(result.statusCode).json(result.body);
  } catch (err) {
    next(err);
  }
});

router.get('/:kind/:id/lyrics', optionalAuth, async (req, res, next) => {
  try {
    const result = await getTrackLyrics({
      kind: req.params.kind,
      id: req.params.id,
      userId: req.user?.user_id || null,
    });
    return res.status(result.statusCode).json(result.body);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
