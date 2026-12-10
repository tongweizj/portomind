// server/routes/sourceAccount.routes.js（TASK-094；TASK-117 起为券商账户的完整增删改查）

const express = require('express');
const router = express.Router();
const controller = require('../controllers/sourceAccount.controller');

router.get('/', controller.list);
router.post('/', controller.create);
router.get('/:id', controller.get);
router.patch('/:id', controller.update);
router.delete('/:id', controller.remove);
// TASK-103：POST 仅因请求体携带用户提供的期初 / 期末余额；不写库
router.post('/:id/cash-reconciliation', controller.reconcileCash);

module.exports = router;
