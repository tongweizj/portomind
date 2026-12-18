// 价格写入规则（#140）：自动写入、手工补录与差异处理一律经此。
// 唯一例外是按记录 id 的 PUT 编辑（price.service.updatePrice，可改代码与日期），它只复用审计与差异关闭。
//
// 业务日 = 价格时刻在资产市场当地的日期；存储桶 = 该日期在 MARKET_TIMEZONE 的零点。
// 同一资产同一业务日只有一条有效价格：读者所见的最新一条。
// 优先级：MANUAL / locked > HISTORY > DAILY；来源不明的旧值自动写入一律保留。
const Price = require('../models/price');
const PriceDifference = require('../models/priceDifference');
const { taskLogger } = require('../config/logger');
const { PRICE_SOURCES, PRICE_RETAINED_REASONS: REASONS } = require('../constants/price.constants');
const { toStorageSymbol } = require('../utils/symbol');
const { MARKET_TIMEZONE, isDateString, dateBounds, marketDate } = require('../utils/marketTime');
const { marketTimezone } = require('./marketDay.service');
const { serviceError } = require('../utils/serviceError');

const MAX_ATTEMPTS = 5;
// 供应商浮点噪声容差；基金净值精确到 4 位小数。
const PRICE_EPSILON = 5e-5;
const RECORDED_REASONS = new Set([
  REASONS.UNKNOWN_SOURCE, REASONS.SAME_DAY_CONFLICT, REASONS.CURRENCY_MISMATCH, REASONS.OVERWRITE_DISABLED
]);

// 历史价覆盖既有自动价的开关：在数据副本上完成盘点验证后再启用。
const overwriteEnabled = () => process.env.PRICE_OVERWRITE_ENABLED === 'true';

function timezoneOf(market) {
  try {
    return marketTimezone(market);
  } catch {
    return MARKET_TIMEZONE;
  }
}

/** value 为 YYYY-MM-DD 时即业务日本身；否则取该时刻在市场当地的日期。 */
function priceBusinessDay(value, market) {
  if (typeof value === 'string' && isDateString(value)) return value;
  const date = new Date(value ?? Date.now());
  if (Number.isNaN(date.getTime())) throw serviceError('Invalid price timestamp', 400, 'INVALID_PRICE');
  return marketDate(date, timezoneOf(market));
}

function normalizeDailyRecord(record) {
  if (!record || typeof record !== 'object') throw new Error('Price record is required');
  const businessDay = priceBusinessDay(record.timestamp, record.market);
  return {
    ...record,
    symbol: toStorageSymbol(record.symbol, record.market),
    timestamp: dateBounds(businessDay).start
  };
}

/** 该资产该业务日的全部记录（含旧时间戳桶），最新在前。 */
function findDayRows(symbol, businessDay) {
  const { start, end } = dateBounds(businessDay);
  return Price.find({ symbol, timestamp: { $gte: start, $lt: end } }).sort({ timestamp: -1 }).lean();
}

const samePrice = (a, b) => Math.abs(a - b) <= PRICE_EPSILON;

// 返回 { outcome: 'inserted'|'updated'|'unchanged'|'retained', reason? }。
function decide(rows, data, { assetCurrency }) {
  const current = rows[0];
  const manual = data.source === PRICE_SOURCES.MANUAL;
  const retained = reason => ({ outcome: 'retained', reason });
  const currencyMismatch = !manual && assetCurrency && data.currency &&
    String(data.currency).toUpperCase() !== String(assetCurrency).toUpperCase();
  if (!current) return currencyMismatch ? retained(REASONS.CURRENCY_MISMATCH) : { outcome: 'inserted' };

  if (manual) {
    const unchanged = samePrice(current.price, data.price) && current.source === PRICE_SOURCES.MANUAL &&
      (data.locked === undefined || Boolean(current.locked) === data.locked);
    return { outcome: unchanged ? 'unchanged' : 'updated' };
  }
  if (currencyMismatch) return retained(REASONS.CURRENCY_MISMATCH);
  if (samePrice(current.price, data.price)) {
    // 历史行情同值确认日常价：升级来源，此后日常同步不再改写。
    const confirms = data.source === PRICE_SOURCES.HISTORY && current.source === PRICE_SOURCES.DAILY;
    return { outcome: 'unchanged', promote: confirms };
  }
  if (rows.some(row => row.locked)) return retained(REASONS.LOCKED);
  if (rows.some(row => row.source === PRICE_SOURCES.MANUAL)) return retained(REASONS.MANUAL_PROTECTED);
  if (rows.length > 1) return retained(REASONS.SAME_DAY_CONFLICT);
  if (!current.source) return retained(REASONS.UNKNOWN_SOURCE);
  if (data.source === PRICE_SOURCES.DAILY) {
    return current.source === PRICE_SOURCES.DAILY ? { outcome: 'updated' } : retained(REASONS.HISTORY_PROTECTED);
  }
  return overwriteEnabled() ? { outcome: 'updated' } : retained(REASONS.OVERWRITE_DISABLED);
}

function correctionOf(row, data) {
  return {
    previousPrice: row.price,
    previousSource: row.source ?? null,
    at: data.updatedAt,
    ...(data.updatedBy ? { by: data.updatedBy } : {})
  };
}

// 条件更新：只在记录仍是读到的那一版时生效，否则返回 null 让调用方重读。
function updateRow(row, changes, correction) {
  return Price.findOneAndUpdate({
    _id: row._id,
    price: row.price,
    source: row.source ?? { $exists: false },
    locked: row.locked ? true : { $ne: true }
  }, { $set: changes, ...(correction ? { $push: { corrections: correction } } : {}) }, { returnDocument: 'after', runValidators: true });
}

async function recordDifference(current, data, businessDay, reason) {
  const filter = { symbol: data.symbol, businessDay, status: 'PENDING' };
  const update = { $set: {
    market: data.market,
    priceId: current ? String(current._id) : null,
    existingPrice: current?.price ?? null,
    existingSource: current?.source ?? null,
    incomingPrice: data.price,
    incomingCurrency: data.currency,
    incomingSource: data.source,
    reason
  } };
  try {
    await PriceDifference.updateOne(filter, update, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    await PriceDifference.updateOne(filter, update);
  }
}

/** 手工写入之后，当日待处理差异已过时：关闭，避免之后被采用覆盖手工值。 */
async function closePendingDifferences(symbol, businessDay, operator) {
  await PriceDifference.updateMany({ symbol, businessDay, status: 'PENDING' }, { $set: {
    status: 'SUPERSEDED',
    resolvedAt: new Date(),
    ...(operator ? { resolvedBy: { id: operator.id, username: operator.username } } : {})
  } });
}

function logWrite(data, previous, context) {
  const audit = {
    symbol: data.symbol, timestamp: data.timestamp.toISOString(), market: data.market,
    trigger: context.trigger, marketGroup: context.marketGroup, batch: context.runKey,
    source: data.source, operator: context.operator?.username,
    writtenAt: new Date().toISOString()
  };
  taskLogger.info('PRICE_UPSERT_PREVIOUS', { ...audit, existing: previous?.price ?? null });
  taskLogger.info('PRICE_UPSERTED', { ...audit, price: data.price, overwritten: Boolean(previous) });
}

/**
 * 写入一条价格。
 *
 * record: { symbol, market?, price, currency?, name?, timestamp（时刻或 YYYY-MM-DD 业务日）, locked? }
 * context:
 *  - source（必填）PRICE_SOURCES；尚未收盘当日的 HISTORY 按 DAILY 处理
 *  - assetCurrency 资产原币种；自动来值币种不符时不写
 *  - operator { id, username } 手工写入的操作人
 *  - expected { price: number|null } 操作者所见的当日价格（null=无价格）；不符抛 409 PRICE_CHANGED
 *  - trigger / marketGroup / runKey / now 审计与时钟
 *
 * 返回 { outcome: 'inserted'|'updated'|'unchanged'|'retained', reason?, businessDay, record }；
 * record 为写入后的有效记录（无记录且未写入时为 null）。
 */
async function writePrice(input, context = {}) {
  if (!Object.values(PRICE_SOURCES).includes(context.source)) throw new Error('Price source is required');
  const price = input?.price == null || input.price === '' ? NaN : Number(input.price);
  if (!Number.isFinite(price) || price < 0) {
    throw serviceError('price must be a non-negative number', 400, 'INVALID_PRICE');
  }
  const normalized = normalizeDailyRecord(input);
  if (!normalized.symbol) throw serviceError('symbol is required', 400, 'INVALID_PRICE');
  const businessDay = priceBusinessDay(input.timestamp, input.market);

  let { source } = context;
  if (source === PRICE_SOURCES.HISTORY &&
      businessDay >= marketDate(context.now || new Date(), timezoneOf(input.market))) {
    source = PRICE_SOURCES.DAILY;
  }
  const data = Object.fromEntries(Object.entries({ ...normalized, price, source, updatedAt: new Date() })
    .filter(([key, value]) => value !== undefined && key !== '_id'));
  if (context.operator) data.updatedBy = { id: context.operator.id, username: context.operator.username };

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const rows = await findDayRows(data.symbol, businessDay);
    const current = rows[0] || null;
    if (context.expected && (context.expected.price === null ? current !== null
      : !current || !samePrice(current.price, context.expected.price))) {
      throw serviceError('价格已被其他写入更新，请刷新后重试', 409, 'PRICE_CHANGED');
    }

    const decision = decide(rows, data, context);
    const result = { outcome: decision.outcome, businessDay, record: current };
    if (decision.outcome === 'retained') {
      if (RECORDED_REASONS.has(decision.reason)) await recordDifference(current, data, businessDay, decision.reason);
      return { ...result, reason: decision.reason };
    }
    if (decision.outcome === 'unchanged') {
      if (source === PRICE_SOURCES.MANUAL) {
        await closePendingDifferences(data.symbol, businessDay, context.operator);
      }
      if (!decision.promote) return result;
      const promoted = await updateRow(current, { source: data.source, updatedAt: data.updatedAt });
      if (promoted) return { ...result, record: promoted };
      continue;
    }

    let saved;
    try {
      // 就地更新保留旧记录自身的时间戳桶；新记录写入规范桶。
      const { timestamp, symbol, ...changes } = data;
      const correction = current && source === PRICE_SOURCES.MANUAL ? correctionOf(current, data) : null;
      saved = current ? await updateRow(current, changes, correction) : await Price.create(data);
    } catch (error) {
      if (error.code !== 11000) throw error;
      continue;
    }
    if (!saved) continue;
    logWrite(data, current, context);
    if (source === PRICE_SOURCES.MANUAL) await closePendingDifferences(data.symbol, businessDay, context.operator);
    return { ...result, record: saved };
  }
  throw serviceError(`Price changed repeatedly during write: ${data.symbol} ${businessDay}`, 409, 'PRICE_CHANGED');
}

/** 日常同步入口。 */
function saveLatest(record, context = {}) {
  return writePrice(record, { ...context, source: PRICE_SOURCES.DAILY });
}

/**
 * 历史行情入口：逐条按规则写入，只处理行情源返回的日期。
 * 返回 { inserted, updated, unchanged, retained, reasons: { [reason]: count } }。
 */
async function saveHistory(records, context = {}) {
  if (!Array.isArray(records)) throw new Error('Price history must be an array');
  const uniqueRecords = new Map();
  for (const record of records) {
    const data = normalizeDailyRecord(record);
    uniqueRecords.set(`${data.symbol}:${data.timestamp.toISOString()}`, record);
  }
  const summary = { inserted: 0, updated: 0, unchanged: 0, retained: 0, reasons: {} };
  for (const record of uniqueRecords.values()) {
    const { outcome, reason } = await writePrice(record, { ...context, source: PRICE_SOURCES.HISTORY });
    summary[outcome] += 1;
    if (reason) summary.reasons[reason] = (summary.reasons[reason] || 0) + 1;
  }
  return summary;
}

/** 某代码待处理的差异，附该业务日当前有效价。 */
async function listPendingDifferences(symbol) {
  const differences = await PriceDifference.find({ symbol, status: 'PENDING' }).sort({ businessDay: -1 }).lean();
  return Promise.all(differences.map(async (item) => {
    const [current] = await findDayRows(item.symbol, item.businessDay);
    return {
      id: String(item._id),
      symbol: item.symbol,
      businessDay: item.businessDay,
      reason: item.reason,
      existingPrice: item.existingPrice ?? null,
      currentPrice: current?.price ?? null,
      currentSource: current?.source ?? null,
      currentLocked: Boolean(current?.locked),
      incomingPrice: item.incomingPrice,
      incomingCurrency: item.incomingCurrency ?? null,
      incomingSource: item.incomingSource
    };
  }));
}

/**
 * 管理员处理差异。action: ADOPT 采用抓取价（来源记为该自动来源，后续按自动价规则同步）；
 * KEEP_AND_LOCK 保留并锁定当前价。expectedPrice 为操作者所见的当前价，不符抛 409。
 */
async function resolveDifference(id, { action, expectedPrice, operator }) {
  if (!['ADOPT', 'KEEP_AND_LOCK'].includes(action)) {
    throw serviceError('action must be ADOPT or KEEP_AND_LOCK', 400, 'INVALID_ACTION');
  }
  const difference = /^[a-f\d]{24}$/i.test(id) ? await PriceDifference.findById(id).lean() : null;
  if (!difference) throw serviceError('Price difference not found', 404, 'DIFFERENCE_NOT_FOUND');
  if (difference.status !== 'PENDING') throw serviceError('该差异已处理', 409, 'DIFFERENCE_RESOLVED');
  if (action === 'ADOPT' && difference.reason === REASONS.CURRENCY_MISMATCH) {
    throw serviceError('来价币种与资产不符，不能直接采用', 409, 'CURRENCY_MISMATCH');
  }
  const rows = await findDayRows(difference.symbol, difference.businessDay);
  const [current] = rows;
  // 差异记录之后录入的手工价或锁定价同样受保护。
  if (action === 'ADOPT' && rows.some(row => row.locked || row.source === PRICE_SOURCES.MANUAL)) {
    throw serviceError('该日价格已手工录入或锁定，不能采用抓取价', 409, 'PRICE_PROTECTED');
  }
  const changed = () => serviceError('价格已被其他写入更新，请刷新后重试', 409, 'PRICE_CHANGED');
  if (current ? expectedPrice == null || !samePrice(current.price, Number(expectedPrice)) : expectedPrice != null) {
    throw changed();
  }

  const audit = { updatedAt: new Date(), updatedBy: { id: operator.id, username: operator.username } };
  if (action === 'ADOPT') {
    const data = {
      price: difference.incomingPrice, source: difference.incomingSource, locked: false,
      ...(difference.incomingCurrency ? { currency: difference.incomingCurrency } : {}), ...audit
    };
    // 改写已有价与手工更正一样留审计（#141）。
    let saved;
    try {
      saved = current ? await updateRow(current, data, correctionOf(current, data)) : await Price.create({
        ...data, symbol: difference.symbol, market: difference.market,
        timestamp: dateBounds(difference.businessDay).start
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      throw changed();
    }
    if (!saved) throw changed();
    logWrite({ ...data, symbol: difference.symbol, market: difference.market, timestamp: saved.timestamp },
      current, { trigger: 'DIFFERENCE_RESOLVE', operator });
  } else if (current && !await updateRow(current, { locked: true, ...audit })) {
    // 该日无价格（来价被拒写）时仅关闭差异。
    throw changed();
  }
  const status = action === 'ADOPT' ? 'ACCEPTED' : 'DISMISSED';
  await PriceDifference.updateOne({ _id: difference._id, status: 'PENDING' },
    { $set: { status, resolvedBy: audit.updatedBy, resolvedAt: audit.updatedAt } });
  return { id: String(difference._id), status };
}

module.exports = { listPendingDifferences, resolveDifference, writePrice, saveLatest, saveHistory, normalizeDailyRecord, priceBusinessDay, findDayRows, correctionOf, closePendingDifferences };
