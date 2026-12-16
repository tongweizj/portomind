// /api/assets/:id/manual-prices — 资产绑定的手工补录与更正（#141），仅管理员。
const express = require('express');
const manualPriceController = require('../controllers/manualPrice.controller');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router({ mergeParams: true });

router.post('/', requireAdmin, manualPriceController.saveManualPrice);

module.exports = router;
