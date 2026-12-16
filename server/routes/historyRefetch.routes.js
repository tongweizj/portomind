// #142 全历史重抓与旧价差异。挂载在全站认证闸门之后；写操作仅管理员。
const router = require('express').Router();
const controller = require('../controllers/historyRefetch.controller');
const { requireAdmin } = require('../middleware/auth');

router.get('/history-refetch', controller.locate);
router.post('/history-refetch', requireAdmin, controller.submit);
router.get('/history-refetch/:jobId', controller.getJob);
router.post('/history-refetch/:jobId/retry', requireAdmin, controller.retry);
router.get('/history-refetch-batches/preview', requireAdmin, controller.previewBatch);
router.post('/history-refetch-batches', requireAdmin, controller.submitBatch);
router.post('/history-refetch-batches/:runId/retry', requireAdmin, controller.retryBatch);
router.get('/price-differences', controller.listDifferences);
router.post('/price-differences/:id/resolve', requireAdmin, controller.resolveDifference);

module.exports = router;
