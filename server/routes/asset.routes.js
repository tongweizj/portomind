const express = require('express');
const router = express.Router();
const assetController = require('../controllers/asset.controller');
const manualPriceRoutes = require('./manualPrice.routes');

router.get('/', assetController.getAllAssets);
router.post('/', assetController.createAsset);
router.get('/:id', assetController.getAssetById);
router.put('/:id', assetController.updateAsset);
router.delete('/:id', assetController.deleteAsset);
router.use('/:id/manual-prices', manualPriceRoutes);

module.exports = router;
