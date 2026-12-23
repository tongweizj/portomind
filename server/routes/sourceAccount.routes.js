// server/routes/sourceAccount.routes.js（TASK-094；TASK-117 起为券商账户的完整增删改查）

const express = require('express');
const router = express.Router();
const controller = require('../controllers/sourceAccount.controller');
const importController = require('../controllers/transactionImport.controller');

router.get('/', controller.list);
router.post('/', controller.create);
router.get('/:id', controller.get);
router.patch('/:id', controller.update);
router.delete('/:id', controller.deleteAccount);
// #190：清空全部流水 / 删除账户（含有流水的账户）：预览确认范围 → 带 scopeToken 确认
router.post('/:id/clear-ledger/preview', controller.previewClearLedger);
router.post('/:id/clear-ledger', controller.clearLedger);
router.post('/:id/delete/preview', controller.previewDeleteAccount);
// #185：结单期初（账户详情回查依据、更正、与补齐的早期流水核对后取代）
router.get('/:id/opening', controller.getOpening);
router.post('/:id/opening', controller.createOpening);
router.put('/:id/opening', controller.correctOpening);
router.post('/:id/opening/reconcile', controller.reconcileOpening);
// TASK-118：账户账本（流水、持仓、现金）
router.get('/:id/transactions', controller.listTransactions);
router.post('/:id/transactions', controller.createTransaction);
router.post('/:id/transactions/funding-reason', controller.recordFundingReason);
router.get('/:id/transactions/:txId', controller.getTransaction);
router.put('/:id/transactions/:txId', controller.updateTransaction);
router.delete('/:id/transactions/:txId', controller.deleteTransaction);
// TASK-119：报表导入的完整批次预览 + 确认（JSON 上传文件内容；请求体上限见 app.js）
router.post('/:id/import/preview', importController.preview);
router.post('/:id/import/commit', importController.commit);
// TASK-183：可续办的导入批次（保存原文件与决议；重开、分批写入、按批次号续办）
router.post('/:id/import/sessions', importController.createSession);
router.get('/:id/import/sessions', importController.listSessions);
router.get('/:id/import/sessions/:sid', importController.getSession);
router.put('/:id/import/sessions/:sid/decisions', importController.saveSessionDecisions);
router.post('/:id/import/sessions/:sid/commit', importController.commitSession);
router.delete('/:id/import/sessions/:sid', importController.closeSession);
// #194：批次内下载待处理 CSV（只读；原文件取自批次）
router.get('/:id/import/sessions/:sid/pending-csv', importController.downloadSessionPendingCsv);
// #169：下载待处理流水 CSV（POST 仅因携带文件内容；不写库）
router.post('/:id/import/pending-csv', importController.downloadPendingCsv);
// #184：已核实券商代码映射（按账户所属券商 + 报表格式复用，带核实依据）
router.get('/:id/import/symbol-mappings', importController.listSymbolMappings);
router.put('/:id/import/symbol-mappings', importController.saveSymbolMapping);
router.delete('/:id/import/symbol-mappings/:mappingId', importController.removeSymbolMapping);
// TASK-121：发起证券划转（当前账户转出，两端一起入账）
router.post('/:id/transfers/preview', controller.previewTransfer);
router.post('/:id/transfers', controller.createTransfer);
router.get('/:id/positions', controller.positions);
router.get('/:id/cash', controller.cash);
router.get('/:id/valuation', controller.valuation);
// TASK-103：POST 仅因请求体携带用户提供的期初 / 期末余额；不写库
router.post('/:id/cash-reconciliation', controller.reconcileCash);

module.exports = router;
