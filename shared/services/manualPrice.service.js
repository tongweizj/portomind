// 资产绑定的手工补录与更正（#141）。标识、市场、币种一律取自资产主数据；写入规则见 priceStorage.service。
const Asset = require('../models/asset');
const { PRICE_SOURCES } = require('../constants/price.constants');
const { isDateString } = require('../utils/marketTime');
const { writePrice, priceBusinessDay } = require('./priceStorage.service');
const { serviceError } = require('../utils/serviceError');

const invalid = message => serviceError(message, 400, 'INVALID_PRICE');
const isPrice = value => typeof value === 'number' && Number.isFinite(value) && value > 0;

/**
 * input: { date: 'YYYY-MM-DD' 业务日, price, expectedPrice: 页面所见的当日价（补录传 null） }
 * 当日价与所见不符抛 409 PRICE_CHANGED。资产不存在返回 null。
 */
async function saveManualPrice(assetId, input = {}, { operator, now } = {}) {
  const { date, price, expectedPrice } = input;
  if (typeof date !== 'string' || !isDateString(date)) throw invalid('日期无效，应为 YYYY-MM-DD');
  if (!isPrice(price)) throw invalid('价格必须是大于 0 的有限数');
  if (expectedPrice !== null && !Number.isFinite(expectedPrice)) throw invalid('expectedPrice 必须是数字或 null');

  const asset = await Asset.findById(assetId).lean();
  if (!asset) return null;
  if (date > priceBusinessDay(now || new Date(), asset.market)) throw invalid('不能录入未来日期的价格');

  return writePrice(
    { symbol: asset.symbol, market: asset.market, currency: asset.currency, name: asset.name, price, timestamp: date },
    { source: PRICE_SOURCES.MANUAL, operator, expected: { price: expectedPrice }, trigger: 'MANUAL' }
  );
}

module.exports = { saveManualPrice };
