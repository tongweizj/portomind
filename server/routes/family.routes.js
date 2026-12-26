// server/routes/family.routes.js
const express = require('express');
const router = express.Router();
const familyController = require('../controllers/family.controller');

// 固定路径先于 /:id 类路由
router.get('/summary', familyController.getFamilySummary);
// 家庭资产日历按日查账（只读）
router.get('/day', familyController.getFamilyDay);
// 年度资产比较（#245，只读）
router.get('/annual-comparison', familyController.getAnnualComparison);

// 汇率管理（家庭层前置）
router.get('/fx/rates', familyController.getFxRates);
router.put('/fx/rates/:currency', familyController.upsertFxRate);
router.post('/fx/sync', familyController.syncFxRates);

module.exports = router;
