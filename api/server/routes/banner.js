const express = require('express');
const { logger } = require('@librechat/data-schemas');
const optionalJwtAuth = require('~/server/middleware/optionalJwtAuth');
const { readInstancePolicy } = require('~/server/services/Config/instancePolicy');
const { getBanner } = require('~/models');

const router = express.Router();

router.get('/', optionalJwtAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const dbBanner = await getBanner(req.user);
    if (dbBanner) {
      return res.status(200).send(dbBanner);
    }

    const policy = await readInstancePolicy();
    if (policy?.banner?.enabled && policy.banner.message && policy.banner.message.trim()) {
      return res.status(200).send({
        bannerId: policy.banner.bannerId,
        message: policy.banner.message,
        displayFrom: '1970-01-01T00:00:00.000Z',
        displayTo: null,
        isPublic: true,
        persistable: !policy.banner.dismissible,
      });
    }

    return res.status(200).send(null);
  } catch (error) {
    logger.error('[getBanner] Error getting banner', error);
    return res.status(500).json({ message: 'Error getting banner' });
  }
});

module.exports = router;
