const express = require('express');
const priceController = require('../controllers/price.controller');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();

// 查询端点保持明确，并全部先于动态 CRUD /:id 注册。
router.get('/today', priceController.getTodayPrices);
router.get('/latest', priceController.getLatestByAsset);
router.get('/date/:date', priceController.getPricesByDate);
router.get('/symbol/:symbol/history', priceController.getPriceHistory);

// 查询对全体登录用户开放；写入仅管理员（#140）。
router.post('/', requireAdmin, priceController.createPrice);
router.get('/:id', priceController.getPriceById);
router.put('/:id', requireAdmin, priceController.updatePrice);
router.delete('/:id', requireAdmin, priceController.deletePrice);

module.exports = router;
