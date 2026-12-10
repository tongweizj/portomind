// server/routes/transaction.routes.js

const express = require('express');
const router = express.Router();
const transactionController = require('../controllers/transaction.controller');
const importController = require('../controllers/transactionImport.controller');

// 固定路径先于 /:id
// TASK-094：完整批次预览 + 确认（JSON 上传文件内容；请求体上限见 app.js importJsonParser）
router.get('/import/template', importController.downloadTemplate);
router.get('/import/format', importController.getFormat);
router.post('/import/preview', importController.preview);
router.post('/import/commit', importController.commit);
// TASK-099：暂存待核对的证券划转一端
router.get('/import/transfers', importController.listStagedTransfers);
router.delete('/import/transfers/:id', importController.discardStagedTransfer);
router.get('/', transactionController.getAllTransactions);
router.get('/:id', transactionController.getTransactionById);
// TASK-118：旧组合写入口停写（410 PORTFOLIO_WRITE_RETIRED）
router.post('/', transactionController.writeRetired);
router.put('/:id', transactionController.writeRetired);
router.delete('/:id', transactionController.writeRetired);

module.exports = router;
