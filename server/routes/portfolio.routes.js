// server/routes/portfolio.routes.js
const express = require('express');
const router = express.Router();
const portfolioController = require('../controllers/portfolio.controller');
const transactionController = require('../controllers/transaction.controller');
const rebalanceController = require('../controllers/rebalance.controller');
const checkRecordController = require('../controllers/checkRecord.controller');

// 组合, 增删改查
router.post('/', portfolioController.createPortfolio);
router.get('/', portfolioController.getAllPortfolios);
// 固定路径路由先于 /:id 注册。
// 组合, 列表汇总（含市值分桶/持仓数/漂移徽标，CM-12）
router.get('/summary', portfolioController.getPortfoliosSummary);
// 更具体的子资源路由先于 /:id 注册。
// 组合, 统计
router.get('/:id/stats/actual-ratios', portfolioController.getActualRatios); // 实时持仓比例
router.get('/:id/stats', portfolioController.getPortfolioStats);

router.get('/:pid/stats/positions',portfolioController.getPositions); // 持仓概览
router.get('/:pid/positions/history',portfolioController.getPositionHistory); // 持仓历史
router.get('/:pid/transactions', transactionController.getByPortfolio); // 流水
router.get('/:pid/overview', portfolioController.getOverview); // 按币种合计与现金（TASK-120）

// 组合成员（TASK-120）：PUT 加入 / 转入，须带确认时的原组合；DELETE 移出
router.put('/:pid/accounts/:accountId', portfolioController.assignAccount);
router.delete('/:pid/accounts/:accountId', portfolioController.removeAccount);

// 组合,配置和再平衡
router.get('/:pid/rebalance-settings', portfolioController.getRebalanceSettings);//获取阈值
router.put('/:pid/rebalance-settings', portfolioController.updateRebalanceSettings); // 更新阈值
// #260：策略设置（目标配置 + 触发条件一次保存）
router.get('/:pid/strategy', portfolioController.getStrategy);
router.put('/:pid/strategy', portfolioController.updateStrategy);
// #262：操作建议 · 检查记录（手动检查 / 倒序列表 / 详情 / 页首摘要）
router.get('/:pid/check-records/summary', checkRecordController.summary);
router.get('/:pid/check-records', checkRecordController.list);
router.post('/:pid/check-records', checkRecordController.createManual);
router.get('/:pid/check-records/:recordId', checkRecordController.get);

// POST /api/portfolios/:pid/rebalance/check
router.post(
    '/:pid/rebalance/check',
    rebalanceController.check
);
// POST /api/portfolios/:pid/rebalance/suggestions
router.post(
    '/:pid/rebalance/suggestions',
    rebalanceController.suggestions
);
// 已停用（TASK-120）：再平衡不再写入流水
router.post(
    '/:pid/rebalance/execute',
    rebalanceController.executionRetired
);
// GET  /api/portfolios/:pid/rebalance/history
router.get(
    '/:pid/rebalance/history',
    rebalanceController.history
);

router.get('/:id', portfolioController.getPortfolioById);
router.put('/:id', portfolioController.updatePortfolio);
router.delete('/:id', portfolioController.deletePortfolio);

module.exports = router;
