// server/routes/sourceAccount.routes.js（TASK-094；TASK-117 起为券商账户的完整增删改查）

const express = require('express');
const router = express.Router();
const controller = require('../controllers/sourceAccount.controller');

router.get('/', controller.list);
router.post('/', controller.create);
router.get('/:id', controller.get);
router.patch('/:id', controller.update);
router.delete('/:id', controller.remove);
// TASK-118：账户账本（流水、持仓、现金）
router.get('/:id/transactions', controller.listTransactions);
router.post('/:id/transactions', controller.createTransaction);
router.get('/:id/transactions/:txId', controller.getTransaction);
router.put('/:id/transactions/:txId', controller.updateTransaction);
router.delete('/:id/transactions/:txId', controller.deleteTransaction);
router.get('/:id/positions', controller.positions);
router.get('/:id/cash', controller.cash);
// TASK-103：POST 仅因请求体携带用户提供的期初 / 期末余额；不写库
router.post('/:id/cash-reconciliation', controller.reconcileCash);

module.exports = router;
