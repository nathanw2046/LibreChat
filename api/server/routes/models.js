const express = require('express');
const { modelController, modelAccessController } = require('~/server/controllers/ModelController');
const { requireJwtAuth } = require('~/server/middleware/');

const router = express.Router();
router.get('/access', requireJwtAuth, modelAccessController);
router.get('/', requireJwtAuth, modelController);

module.exports = router;
