const express = require('express');
const controller = require('../controllers/tradingCalendar.controller');

const router = express.Router();

// GET /api/trading-calendar?year=&month=（缺省 = 最近 100 个自然日）
router.get('/', controller.getTradingCalendar);

module.exports = router;
