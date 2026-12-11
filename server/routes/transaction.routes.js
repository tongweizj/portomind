// server/routes/transaction.routes.js

const express = require('express');
const router = express.Router();
const transactionController = require('../controllers/transaction.controller');
const importController = require('../controllers/transactionImport.controller');

// 固定路径先于 /:id
// TASK-094：标准模板与格式说明。预览 / 确认在券商账户下发起（TASK-119），旧组合导入入口停用（410）
router.get('/import/template', importController.downloadTemplate);
router.get('/import/format', importController.getFormat);
router.post('/import/preview', transactionController.writeRetired);
router.post('/import/commit', transactionController.writeRetired);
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
