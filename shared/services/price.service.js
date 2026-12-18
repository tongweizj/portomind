const { getLatestPriceDetails } = require('./marketData.service');
const Price = require('../models/price');
const Asset = require('../models/asset');
const { ASSET_MARKETS } = require('../constants/asset.constants');
const { marketFromSuffix, normalizeSymbol, toStorageSymbol } = require('../utils/symbol');
const { dateBounds, monthBounds, todayString } = require('../utils/marketTime');
const { PRICE_SOURCES } = require('../constants/price.constants');
const { writePrice, priceBusinessDay, findDayRows, correctionOf, closePendingDifferences } = require('./priceStorage.service');
const { serviceError } = require('../utils/serviceError');

function pagedFind(query, { page, pageSize, sort = { timestamp: -1, symbol: 1 } }) {
  return Promise.all([
    Price.countDocuments(query),
    Price.find(query)
      .sort(sort)
      .skip((page - 1) * pageSize)
      .limit(pageSize)
  ]).then(([total, data]) => ({ total, data }));
}

/** 全部标的各自的最新价及新鲜度（行情页用）；从无价格的标的各字段为 null。 */
async function getLatestByAsset({ now = new Date() } = {}) {
  const assets = await Asset.find({}).select('symbol market').lean();
  const markets = new Map(assets.map(asset => [asset.symbol, asset.market]));
  const details = await getLatestPriceDetails([...markets.keys()], { now, markets, throwOnError: true });
  return [...markets.keys()].sort().map(symbol => {
    const detail = details[symbol];
    return {
      symbol,
      price: detail?.price ?? null,
      priceDate: detail?.timestamp ? todayString(detail.timestamp) : null,
      stale: detail?.stale ?? null,
      source: detail?.source ?? null
    };
  });
}

async function getPricesByDate(date, { page = 1, pageSize = 20 } = {}) {
  const { start, end } = dateBounds(date);
  return pagedFind(
    { timestamp: { $gte: start, $lt: end } },
    { page, pageSize, sort: { symbol: 1, timestamp: -1 } }
  );
}

async function getTodayLatest({ page = 1, pageSize = 20, now = new Date() } = {}) {
  const date = todayString(now);
  const { start, end } = dateBounds(date);
  const [result = { metadata: [], data: [] }] = await Price.aggregate([
    { $match: { timestamp: { $gte: start, $lt: end } } },
    { $sort: { timestamp: -1 } },
    { $group: {
      _id: '$symbol',
      symbol: { $first: '$symbol' },
      name: { $first: '$name' },
      price: { $first: '$price' },
      currency: { $first: '$currency' },
      market: { $first: '$market' },
      timestamp: { $first: '$timestamp' }
    } },
    { $project: { _id: 0, symbol: 1, name: 1, price: 1, currency: 1, market: 1, timestamp: 1 } },
    { $facet: {
      metadata: [{ $count: 'total' }],
      data: [
        { $sort: { symbol: 1 } },
        { $skip: (page - 1) * pageSize },
        { $limit: pageSize }
      ]
    } }
  ]);
  return { date, total: result.metadata[0]?.total || 0, data: result.data };
}

function historyTimestampQuery({ year, month, from, to }) {
  if (year !== undefined) {
    if (month !== undefined) return monthBounds(year, month);
    const start = dateBounds(`${year}-01-01`).start;
    const end = dateBounds(`${year + 1}-01-01`).start;
    return { start, end };
  }

  const range = {};
  if (from) range.start = dateBounds(from).start;
  if (to) range.end = dateBounds(to).end;
  return range;
}

async function getPriceHistory(symbol, options = {}) {
  const { page = 1, pageSize = 20 } = options;
  const query = { symbol: normalizeSymbol(symbol) };
  const { start, end } = historyTimestampQuery(options);
  if (start || end) {
    query.timestamp = {};
    if (start) query.timestamp.$gte = start;
    if (end) query.timestamp.$lt = end;
  }
  return pagedFind(query, { page, pageSize, sort: { timestamp: -1 } });
}

const getPriceById = id => Price.findById(id);
async function normalizeManualPrice(data) {
  if (data.symbol == null) return data;

  const symbol = normalizeSymbol(data.symbol);
  let market = normalizeSymbol(data.market) || marketFromSuffix(symbol);
  if (symbol && !market) {
    // market 可省略。裸码只有在资产主数据给出唯一市场时才派生。
    const candidates = [symbol, ...ASSET_MARKETS.map(item => toStorageSymbol(symbol, item))];
    const markets = await Asset.distinct('market', { symbol: { $in: candidates }, market: { $in: ASSET_MARKETS } });
    if (markets.length === 1) market = markets[0];
  }

  return {
    ...data,
    symbol: toStorageSymbol(symbol, market),
    ...(market ? { market } : {})
  };
}

// 请求体可写字段；来源、操作人与时间由服务端决定。
const MANUAL_FIELDS = ['symbol', 'name', 'price', 'currency', 'market', 'timestamp', 'locked'];

function manualInput(data = {}) {
  const input = Object.fromEntries(MANUAL_FIELDS.filter(key => data[key] !== undefined).map(key => [key, data[key]]));
  if (input.locked !== undefined && typeof input.locked !== 'boolean') {
    throw serviceError('locked must be a boolean', 400, 'INVALID_PRICE');
  }
  return input;
}

/** 手工补录：该业务日已有价格时按手工更正处理，不新增第二条。 */
async function createPrice(data, { operator } = {}) {
  const input = await normalizeManualPrice(manualInput(data));
  const { record } = await writePrice(input, { source: PRICE_SOURCES.MANUAL, operator, trigger: 'MANUAL' });
  return record;
}

async function updatePrice(id, data, { operator } = {}) {
  let update = manualInput(data);
  if (update.symbol !== undefined || update.market !== undefined || update.timestamp !== undefined) {
    const current = await Price.findById(id).select('symbol market timestamp').lean();
    if (!current) return null;
    if (update.symbol !== undefined || update.market !== undefined) {
      update = await normalizeManualPrice({ symbol: current.symbol, market: current.market, ...update });
    }
    const currentDay = todayString(current.timestamp);
    let day = currentDay;
    if (update.timestamp !== undefined) {
      day = priceBusinessDay(update.timestamp, update.market ?? current.market);
      update.timestamp = dateBounds(day).start;
    }
    const symbol = update.symbol ?? current.symbol;
    if (symbol !== current.symbol || day !== currentDay) {
      const occupied = await findDayRows(symbol, day);
      if (occupied.some(row => String(row._id) !== String(id))) {
        throw serviceError('该业务日已有价格', 409, 'PRICE_DAY_OCCUPIED');
      }
    }
  }

  const changes = {
    ...update,
    source: PRICE_SOURCES.MANUAL,
    updatedAt: new Date(),
    ...(operator ? { updatedBy: { id: operator.id, username: operator.username } } : {})
  };
  const options = { returnDocument: 'after', runValidators: true, context: 'query' };
  const closeDifferences = async (saved) => {
    if (saved?.timestamp) {
      await closePendingDifferences(saved.symbol, priceBusinessDay(saved.timestamp, saved.market), operator);
    }
    return saved;
  };
  if (changes.price === undefined) return closeDifferences(await Price.findByIdAndUpdate(id, changes, options));

  // 改价时同步追加更正审计；条件更新保证记下的原价就是被改掉的那个。
  const previous = await Price.findById(id).select('price source').lean();
  if (!previous) return null;
  const saved = await Price.findOneAndUpdate(
    { _id: id, price: previous.price },
    { $set: changes, $push: { corrections: correctionOf(previous, changes) } },
    options
  );
  if (!saved) {
    throw serviceError('价格已被其他写入更新，请刷新后重试', 409, 'PRICE_CHANGED');
  }
  return closeDifferences(saved);
}
const deletePrice = id => Price.findByIdAndDelete(id);

module.exports = {
  getLatestByAsset,
  getPricesByDate,
  getTodayLatest,
  getPriceHistory,
  getPriceById,
  createPrice,
  updatePrice,
  deletePrice
};
