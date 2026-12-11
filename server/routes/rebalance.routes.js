// server/routes/rebalance.routes.js —— 挂载于 /api/rebalance

const express = require('express');
const router = express.Router();
const rebalanceController = require('../controllers/rebalance.controller');

// 只改记录状态，不写流水（TASK-120）
router.post('/:recordId/mark-adjusted', rebalanceController.markAdjusted);
router.post('/:recordId/unmark-adjusted', rebalanceController.unmarkAdjusted);

// 已停用：曾写入反向交易 / 重新生成待执行记录
router.post('/:recordId/revoke', rebalanceController.executionRetired);
router.post('/:recordId/reexecute', rebalanceController.executionRetired);

module.exports = router;
