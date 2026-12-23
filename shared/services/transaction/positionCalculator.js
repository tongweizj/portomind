const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const { MARKET_TIMEZONE, todayString } = require('../../utils/marketTime');
const { TRANSACTION_ACTIONS, POSITION_ACTIONS, TRANSFER_ACTIONS, isCashAction } = require('../../constants/transaction.constants');

dayjs.extend(utc);
dayjs.extend(timezone);

const EPSILON = 1e-10;

// 成本 / 已实现盈亏未知（null）时保持 null：缺价不猜，绝不按 0 累加（#224）
const addKnown = (left, right) => (left === null || right === null ? null : left + right);

// 账户期初（#185）：结单日终的持仓以合成条目并入重放，不是真实流水（见 transaction/accountOpening.js）。
// opening 条目 = 某标的在期初日终的份额与剩余成本（carryCost），coverDay 之前（含当日）成交的份额 / 成本影响已含在其中；
// opening_cash 条目只服务现金汇总，不进持仓重放。
const OPENING_ACTION = 'opening';
const OPENING_CASH_ACTION = 'opening_cash';
const isOpeningCash = transaction => String(transaction?.action || '').trim().toLowerCase() === OPENING_CASH_ACTION;

function calculationError(code, message) {
  const error = new Error(message);
  error.status = 400;
  error.code = code;
  return error;
}

// 拆股比例核对的相对容差（券商份额变动可带小数位）
const SPLIT_TOLERANCE = 1e-6;

/** 拆股：份额按带符号变动调整，剩余成本与已实现盈亏保持不变。 */
function applySplit(position, delta, splitRatio, transactionDate) {
  const on = transactionDate.toISOString().slice(0, 10);
  if (position.quantity <= EPSILON) {
    throw calculationError('SPLIT_NO_POSITION', `拆股前没有 ${position.symbol} 的持仓（${on}）`);
  }
  const after = position.quantity + delta;
  if (after <= EPSILON) {
    throw calculationError('SPLIT_RATIO_CONFLICT', `${position.symbol} 份额变动 ${delta} 使拆股后份额不为正（拆股前 ${position.quantity}，${on}）`);
  }
  if (splitRatio !== undefined && splitRatio !== null && splitRatio !== '') {
    const ratio = Number(splitRatio);
    if (!Number.isFinite(ratio) || ratio <= 0) {
      throw calculationError('INVALID_SPLIT_RATIO', `${position.symbol} 的拆股比例无效`);
    }
    const expected = position.quantity * (ratio - 1);
    if (Math.abs(expected - delta) > SPLIT_TOLERANCE * Math.max(1, Math.abs(expected))) {
      throw calculationError(
        'SPLIT_RATIO_CONFLICT',
        `${position.symbol} 拆股比例 ${ratio} 与份额变动不一致：拆股前 ${position.quantity}，按比例应变动 ${expected}，实际 ${delta}（${on}）`
      );
    }
  }
  position.quantity = after;
}

/** 提示文案中的份额：去掉浮点尾数。 */
const shares = value => Number(value.toFixed(6));

function orderNumber(value, fallback) {
  const number = Number(value);
  return value === null || value === undefined || value === '' || !Number.isFinite(number) ? fallback : number;
}

// 预览中尚未写入的导入行使用的批次键：按码位比较排在任何已入账 ObjectId 之后。
const PREVIEW_BATCH_KEY = '~preview';

function codeUnitCompare(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function batchKeyOf(transaction) {
  const batchId = transaction.source?.importBatchId;
  return batchId === undefined || batchId === null ? '' : String(batchId);
}

/**
 * 重放顺序（TASK-096）：(当地交易日 localTradeDay, orderRank, date, 导入批次, sequence, _id)。
 * - 带时刻流水按其时区的日历日分桶，仅日期流水按报表日期（存当日 UTC 零点）分桶，二者在同一当地交易日比较；
 * - orderRank：用户确认的同日先后（默认 0），只在同一交易日内生效，不改写成交时刻；
 * - 同一时刻：手动 / 旧流水（无批次）在前，导入流水按批次先后（ObjectId 时间序），
 *   同批次内按 sequence（原行顺序，时间正序）；预览行用 PREVIEW_BATCH_KEY 排在全部已入账流水之后；
 * - _id：最终稳定次序。字符串一律按码位比较（localeCompare 会把 '~' 排在十六进制字符之前）。
 * 预览、确认后重放与后续编辑共用此比较器，保证三者顺序一致。
 */
function compareTransactions(left, right) {
  const leftTime = new Date(left.date).getTime();
  const rightTime = new Date(right.date).getTime();
  const leftDay = localTradeDay(left) || '';
  const rightDay = localTradeDay(right) || '';
  if (leftDay !== rightDay) return leftDay < rightDay ? -1 : 1;
  const rankDifference = orderNumber(left.orderRank, 0) - orderNumber(right.orderRank, 0);
  if (rankDifference !== 0) return rankDifference;
  if (leftTime !== rightTime) return leftTime - rightTime;
  const batchDifference = codeUnitCompare(batchKeyOf(left), batchKeyOf(right));
  if (batchDifference !== 0) return batchDifference;
  const sequenceDifference = orderNumber(left.sequence, -1) - orderNumber(right.sequence, -1);
  if (sequenceDifference !== 0) return sequenceDifference;
  return codeUnitCompare(String(left._id || ''), String(right._id || ''));
}

// 带时刻流水的当地日缓存（重放排序中比较器会被调用很多次；键 = 时刻 + 时区）
const localDayCache = new Map();
const LOCAL_DAY_CACHE_LIMIT = 50000;

/**
 * 流水的当地交易日（YYYY-MM-DD，代码审查 S5）：带时刻（dateKind='datetime'）按其时区（缺省 MARKET_TIMEZONE）取日历日；
 * 仅日期流水与旧数据（无 dateKind）存当日 UTC 零点，直接取 UTC 日期。compareTransactions 与导入同日顺序核对共用。
 */
function localTradeDay(transaction) {
  const date = new Date(transaction.date);
  const time = date.getTime();
  if (Number.isNaN(time)) return null;
  if (transaction.dateKind !== 'datetime') return date.toISOString().slice(0, 10);
  const zone = transaction.timeZone || MARKET_TIMEZONE;
  const key = `${time}|${zone}`;
  let day = localDayCache.get(key);
  if (day === undefined) {
    if (localDayCache.size >= LOCAL_DAY_CACHE_LIMIT) localDayCache.clear();
    day = dayjs(date).tz(zone).format('YYYY-MM-DD');
    localDayCache.set(key, day);
  }
  return day;
}

function latestPriceFor(latestPrices, symbol) {
  const value = latestPrices instanceof Map ? latestPrices.get(symbol) : latestPrices?.[symbol];
  const price = value && typeof value === 'object' ? value.price : value;
  if (price === null || price === undefined || price === '') return null;
  return Number.isFinite(Number(price)) ? Number(price) : null;
}

/**
 * 使用移动平均成本重放标准化交易。该函数不访问数据库，也不做汇率换算。
 * 不同币种通过 currency 保持隔离，调用方不可直接跨币种汇总。
 *
 * 口径（TR-06/TR-07）：
 * - buy：数量 += qty，成本 += qty×price + fee（成本含费）；
 * - sell：数量 -= qty，成本按卖出前均价减记，realizedPnl += (price - avgCost)×qty - fee（净得扣费）；
 * - div_cash：现金分红，不进持仓（数量/成本不变），realizedPnl 不变；
 * - tax / interest / cash_in / cash_out / fee（TASK-097）：纯现金流水，同样不进持仓；
 *   现金类流水可无标的、无数量单价，直接跳过（现金余额另行核对，见 #103）；
 * - div_reinvest：分红再投，等价 buy（数量与成本增加，含 fee）；
 * - transfer_out（TASK-099）：证券转出，数量 -= qty，成本按转出前均价减记，不产生已实现盈亏；
 *   不允许超过当时可用数量（同 sell）；price 只是快照，不参与计算；
 * - transfer_in（TASK-099）：证券转入，数量 += qty，成本 += carryCost（承接成本，转入资产原币种）；
 *   缺 carryCost 时报 INVALID_CARRY_COST，不按 qty×price 猜成本；
 * - split（TASK-098）：quantity = 带符号份额变动（拆股为正、合股为负），price / fee 不参与；
 *   总成本不变、单位成本按新份额重算、已实现盈亏不变。拆股前须有持仓（SPLIT_NO_POSITION）；
 *   splitRatio（新份额 / 旧份额）已知时须满足 旧份额 ×(ratio-1) = 份额变动，且拆后份额须为正（SPLIT_RATIO_CONFLICT）；
 * - fee 只影响发生之后的持仓，不回溯漂移（重放天然满足）。
 * - 成本未换算（#224）：期初 carryCost 为 null，或 transfer_in 带 costUnconverted 时，剩余成本为 null，
 *   之后的卖出 / 转出减记与已实现盈亏同为 null（份额照常重放）；清仓后剩余成本重新为 0，已实现盈亏保持 null。
 *
 * options.onApply(transaction, effect)：每条流水应用后回调（effect.removedCost 为转出 / 卖出减记的成本），
 * 供导入预览取得转出端的承接成本。
 */
function replayLedger(transactions, options = {}) {
  if (!Array.isArray(transactions)) {
    throw calculationError('INVALID_TRANSACTIONS', '流水列表格式无效');
  }

  const positions = new Map();
  // 有期初条目的标的：成交日不晚于期初日的流水已含在期初里，不再重放（不重复计入）
  const coverDays = new Map();
  for (const transaction of transactions) {
    if (transaction.action === OPENING_ACTION) coverDays.set(String(transaction.symbol).toUpperCase(), transaction.coverDay);
  }
  const ordered = [...transactions].sort(compareTransactions);

  for (const transaction of ordered) {
    const action = String(transaction.action || '').trim().toLowerCase();
    if (isCashAction(action) || action === OPENING_CASH_ACTION) continue;
    const symbol = String(transaction.symbol || '').trim().toUpperCase();
    if (action === OPENING_ACTION) {
      const opened = {
        symbol,
        assetType: transaction.assetType,
        market: transaction.market,
        currency: transaction.currency,
        quantity: Number(transaction.quantity),
        remainingCost: transaction.carryCost === null ? null : Number(transaction.carryCost),
        realizedPnl: 0
      };
      positions.set(symbol, opened);
      if (options.onApply) options.onApply(transaction, { removedCost: 0, position: { ...opened } });
      continue;
    }
    if (coverDays.has(symbol) && (localTradeDay(transaction) || '') <= coverDays.get(symbol)) continue;
    const quantity = Number(transaction.quantity);
    const tradePrice = Number(transaction.price);
    const fee = Number(transaction.fee) || 0;
    const transactionDate = new Date(transaction.date);

    if (!symbol) throw calculationError('INVALID_SYMBOL', '流水缺少标的代码');
    if (!TRANSACTION_ACTIONS.includes(action)) {
      throw calculationError('INVALID_ACTION', `${symbol} 的流水类型无效`);
    }
    const isSplit = action === 'split';
    if (!Number.isFinite(quantity) || (isSplit ? Math.abs(quantity) < EPSILON : quantity <= 0)) {
      throw calculationError('INVALID_QUANTITY', `${symbol} 的流水数量无效`);
    }
    const carryCost = Number(transaction.carryCost);
    const unconverted = action === 'transfer_in' && transaction.costUnconverted === true;
    if (action === 'transfer_in' && !unconverted && (transaction.carryCost === null || transaction.carryCost === undefined ||
        transaction.carryCost === '' || !Number.isFinite(carryCost) || carryCost < 0)) {
      throw calculationError('INVALID_CARRY_COST', `${symbol} 的转入记录缺少承接成本`);
    }
    // split 不记单价；划转两端的 price 只是成本快照，不参与重放（TASK-099）
    if (!isSplit && !TRANSFER_ACTIONS.includes(action) && (!Number.isFinite(tradePrice) || tradePrice <= 0)) {
      throw calculationError('INVALID_PRICE', `${symbol} 的流水单价无效`);
    }
    if (!Number.isFinite(fee) || fee < 0) {
      throw calculationError('INVALID_FEE', `${symbol} 的流水手续费无效`);
    }
    if (Number.isNaN(transactionDate.getTime())) {
      throw calculationError('INVALID_DATE', `${symbol} 的流水日期无效`);
    }

    const position = positions.get(symbol) || {
      symbol,
      assetType: transaction.assetType,
      market: transaction.market,
      currency: transaction.currency,
      quantity: 0,
      remainingCost: 0,
      realizedPnl: 0
    };

    let removedCost = 0;
    if (isSplit) {
      applySplit(position, quantity, transaction.splitRatio, transactionDate);
    } else if (action === 'buy' || action === 'div_reinvest') {
      // div_reinvest 等价买入（分红再投转增持仓）
      position.quantity += quantity;
      position.remainingCost = addKnown(position.remainingCost, quantity * tradePrice + fee);
    } else if (action === 'transfer_in') {
      position.quantity += quantity;
      position.remainingCost = unconverted ? null : addKnown(position.remainingCost, carryCost);
    } else {
      if (quantity > position.quantity + EPSILON) {
        throw calculationError(
          'INSUFFICIENT_POSITION',
          `可用持仓不足：${localTradeDay(transaction)} ${action === 'sell' ? '卖出' : '转出'} ${symbol} ${shares(quantity)} 份，当时可用 ${shares(position.quantity)} 份`
        );
      }
      let averageCost = 0;
      if (position.remainingCost === null) averageCost = null;
      else if (position.quantity > EPSILON) averageCost = position.remainingCost / position.quantity;
      removedCost = averageCost === null ? null : averageCost * quantity;
      position.quantity -= quantity;
      position.remainingCost = removedCost === null ? null : position.remainingCost - removedCost;
      // 划转只移动份额与成本，不产生买卖盈亏
      if (action === 'sell') {
        position.realizedPnl = addKnown(position.realizedPnl,
          averageCost === null ? null : (tradePrice - averageCost) * quantity - fee);
      }
      if (Math.abs(position.quantity) < EPSILON) {
        position.quantity = 0;
        position.remainingCost = 0;
      }
    }

    position.assetType = transaction.assetType || position.assetType;
    position.market = transaction.market || position.market;
    position.currency = transaction.currency || position.currency;
    positions.set(symbol, position);
    if (options.onApply) options.onApply(transaction, { removedCost, position: { ...position } });
  }

  return positions;
}

/**
 * 价格新鲜度字段。只有最新价以详情对象传入（marketData.getLatestPriceDetails）时才有；
 * priceStale：true 过期 / false 正常 / null 无法判断。
 */
function priceFreshness(latestPrices, symbol) {
  const detail = latestPrices instanceof Map ? latestPrices.get(symbol) : latestPrices?.[symbol];
  if (!detail || typeof detail !== 'object') return {};
  return {
    priceDate: detail.timestamp ? todayString(detail.timestamp) : null,
    priceStale: detail.stale ?? null,
    priceBasis: detail.basis ?? null,
    priceSource: detail.source ?? null
  };
}

/** 已估值但价格过期或无法判断新旧的持仓；只提示，仍按该价格计入市值。 */
function stalePricesOf(positions) {
  const stale = positions
    .filter(position => position.marketValue != null && position.priceStale !== undefined && position.priceStale !== false)
    .map(({ symbol, priceDate, priceStale }) => [symbol, { symbol, priceDate, priceStale }]);
  // 价格按标的取，同一标的的两个币种持仓只列一次
  return [...new Map(stale).values()];
}

/** 为一条持仓（数量 > 0）补上均价、市值与未实现盈亏；缺价时为 null。 */
function valuePosition(position, latestPrices = {}) {
  const avgCost = position.remainingCost === null ? null : position.remainingCost / position.quantity;
  const latestPrice = latestPriceFor(latestPrices, position.symbol);
  const marketValue = latestPrice == null ? null : position.quantity * latestPrice;
  const unrealizedPnl = marketValue == null || position.remainingCost === null ? null : marketValue - position.remainingCost;
  const pnlPct = unrealizedPnl == null || position.remainingCost <= EPSILON
    ? null
    : unrealizedPnl / position.remainingCost * 100;
  return {
    ...position,
    avgCost,
    // totalCost/price/pnl 是现有前端字段的兼容别名。
    totalCost: position.remainingCost,
    latestPrice,
    price: latestPrice,
    marketValue,
    unrealizedPnl,
    pnl: unrealizedPnl,
    pnlPct,
    ...priceFreshness(latestPrices, position.symbol)
  };
}

/**
 * 持仓（仅数量 > 0）。重放口径见 replayLedger；
 * replayLedger 另返回已清仓标的（含已实现盈亏），供导入顺序核对比较同日结果。
 */
function calculatePositions(transactions, latestPrices = {}) {
  const positions = replayLedger(transactions);
  return [...positions.values()]
    .filter(position => position.quantity > EPSILON)
    .sort((left, right) => left.symbol.localeCompare(right.symbol))
    .map(position => valuePosition(position, latestPrices));
}

function periodKey(value, interval) {
  const date = dayjs(value).tz(MARKET_TIMEZONE);
  if (!date.isValid()) throw calculationError('INVALID_DATE', '历史数据中的日期无效');
  if (interval === 'month') return date.format('YYYY-MM');
  if (interval === 'week') return date.startOf('week').format('YYYY-MM-DD');
  return date.format('YYYY-MM-DD');
}

/**
 * 历史快照。每个时点以截至当时的流水与价格调用 positionsOf，确保概览与历史规则一致；
 * 默认按单一账本重放，多账户汇总见 accountAggregate.js。positionsOf 给出 null 成本时该行金额为 null。
 */
function calculatePositionHistory(transactions, prices, interval = 'day', positionsOf = calculatePositions) {
  if (!['day', 'week', 'month'].includes(interval)) {
    throw calculationError('INVALID_INTERVAL', '统计粒度须为 day、week 或 month');
  }
  if (!Array.isArray(transactions) || !Array.isArray(prices)) {
    throw calculationError('INVALID_HISTORY_INPUT', '历史数据格式无效');
  }

  const transactionGroups = new Map();
  const priceGroups = new Map();
  const periodKeys = new Set();
  const add = (map, key, value) => map.set(key, [...(map.get(key) || []), value]);

  // 现金类流水不影响持仓，也不应产生额外币种行（TASK-097）
  for (const transaction of transactions.filter(item => !isCashAction(String(item.action || '').trim().toLowerCase()) && !isOpeningCash(item))) {
    const key = periodKey(transaction.date, interval);
    periodKeys.add(key);
    add(transactionGroups, key, transaction);
  }
  for (const price of prices) {
    const key = periodKey(price.timestamp, interval);
    periodKeys.add(key);
    add(priceGroups, key, price);
  }

  const ledger = [];
  const latestPrices = {};
  const currenciesSeen = new Set();
  const history = [];

  for (const key of [...periodKeys].sort()) {
    const periodTransactions = (transactionGroups.get(key) || []).sort(compareTransactions);
    ledger.push(...periodTransactions);
    for (const transaction of periodTransactions) {
      currenciesSeen.add(transaction.currency || 'UNKNOWN');
    }
    const periodPrices = [...(priceGroups.get(key) || [])]
      .sort((left, right) => new Date(left.timestamp) - new Date(right.timestamp));
    for (const price of periodPrices) {
      if (Number.isFinite(Number(price.price))) {
        latestPrices[String(price.symbol).toUpperCase()] = Number(price.price);
      }
    }

    const positions = positionsOf(ledger, latestPrices);
    for (const currency of [...currenciesSeen].sort()) {
      const currencyPositions = positions.filter(
        position => (position.currency || 'UNKNOWN') === currency
      );
      const remainingCost = currencyPositions.some(item => item.remainingCost == null)
        ? null
        : currencyPositions.reduce((sum, item) => sum + item.remainingCost, 0);
      const hasMissingPrice = currencyPositions.some(item => item.marketValue == null);
      const marketValue = hasMissingPrice
        ? null
        : currencyPositions.reduce((sum, item) => sum + item.marketValue, 0);
      const unrealizedPnl = marketValue == null || remainingCost == null ? null : marketValue - remainingCost;
      history.push({
        date: key,
        currency,
        quantity: currencyPositions.length === 1 ? currencyPositions[0].quantity : null,
        remainingCost,
        costBaseline: remainingCost,
        marketValue,
        unrealizedPnl,
        pnlPct: unrealizedPnl == null || remainingCost <= EPSILON
          ? null
          : unrealizedPnl / remainingCost * 100,
        positions: currencyPositions
      });
    }
  }

  return history;
}

module.exports = {
  EPSILON,
  addKnown,
  OPENING_ACTION,
  OPENING_CASH_ACTION,
  calculatePositions,
  valuePosition,
  stalePricesOf,
  replayLedger,
  localTradeDay,
  calculatePositionHistory,
  compareTransactions,
  PREVIEW_BATCH_KEY,
  POSITION_ACTIONS,
  TRANSFER_ACTIONS,
  periodKey
};
