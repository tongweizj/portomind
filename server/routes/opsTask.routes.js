// server/routes/opsTask.routes.js
//
// TASK-070/071/072/074/075：运维中心手动任务端点。挂载在全站认证闸门之后，
// 不重复 requireAuth。会写价格的端点要求管理员（#140）；
// 完整性刷新（repair: false）与记录查询仍沿用 Spec #66 的 UI-only 约定。

const router = require('express').Router();
const controller = require('../controllers/opsTask.controller');
const { requireAdmin } = require('../middleware/auth');

router.post('/integrity-check', controller.startIntegrityCheck);
router.post('/price-sync', requireAdmin, controller.startPriceSync);
router.post('/assets/:id/price-backfill', requireAdmin, controller.startAssetHistoryBackfill);
router.post('/price-backfill', requireAdmin, controller.startBatchAssetHistoryBackfill);
router.get('/task-runs', controller.listTaskRecords);
router.get('/task-runs/:id', controller.getTaskRun);

module.exports = router;
