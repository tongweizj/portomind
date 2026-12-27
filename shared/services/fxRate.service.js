// 汇率服务：采集（Valet 日期范围 / er-api 备份）、多来源独立入库、统一取值。
// - upsertQuote：按 (币种, 实际报价日期, 来源) 幂等写入；同源重跑无重复，修订只更新该来源；
// - collectValetRange / collectErApiBackup / collectDailyRates：采集，供日常任务（#130）与历史回填（#131）复用；
// - getRateForDate / getRatesForDate / getRateAsOf：交易日历（#128）统一取值，
//   同日优先级 Valet → er-api（备份）→ H.10 → 人工录入；仅同步日期的存量记录不参与同日取值；
// - getLatestRateQuotes / getLatestRates：家庭 / 券商账户估值读取，统一走 evaluateFxRateValidity（#254）；
//   估值用 getLatestRateQuotes（带日期与来源），getLatestRates 只是它的数值视图；
// - getLatestRateDocs：汇率列表展示 / 维护读取，沿用 selectLatest（可回退同步日期记录），不参与估值有效性判断。
// 取值缺失返回 null / 不出现在结果里（缺价不猜）。
const dayjs = require('dayjs');
const FxRate = require('../models/fxRate');
const valetFetcher = require('../fetchers/valetFetcher');
const erApiFetcher = require('../fetchers/erApiFetcher');
const { logger } = require('../config/logger');
const {
  FX_CURRENCIES, FX_SOURCES, FX_SOURCE_PRIORITY, FX_SOURCE_LABELS, FX_DATE_BASIS, FX_BATCH_TIMEZONE,
  FX_RATE_STATUS, FX_RATE_DIRECTION
} = require('../constants/fx.constants');
const { marketDate, householdTimeZone } = require('../utils/marketTime');
const { DATE_RE, dateStringOf, priorityOf } = require('../utils/fxQuote');
const { evaluateFxRateValidity } = require('./fxRateValidity');

const SUPPORTED_CURRENCIES = [...FX_CURRENCIES];

// ─────────────── 日期与写入 ───────────────

function dayStartOf(date) {
  if (typeof date === 'string' && DATE_RE.test(date)) return new Date(`${date}T00:00:00.000Z`);
  const value = new Date(date);
  if (Number.isNaN(value.getTime())) throw new Error(`Invalid date: ${date}`);
  value.setUTCHours(0, 0, 0, 0);
  return value;
}

/** time_last_update_utc（如 "Sat, 12 Dec 2026 00:02:31 +0000"）→ 多伦多批次日期 YYYY-MM-DD。 */
function toBatchDate(timeLastUpdateUtc) {
  const instant = new Date(timeLastUpdateUtc);
  if (!timeLastUpdateUtc || Number.isNaN(instant.getTime())) {
    throw new Error(`Invalid time_last_update_utc: ${timeLastUpdateUtc}`);
  }
  return marketDate(instant, FX_BATCH_TIMEZONE);
}

/**
 * 按 (currency, date, source) 幂等写入一条报价。
 * @param {Object} quote { currency, date, source, rateToCny, note?, providerUpdatedAt?, syncedAt?, dateBasis?, inputs? }
 */
async function upsertQuote({
  currency, date, source, rateToCny, note = '', providerUpdatedAt, syncedAt, dateBasis = FX_DATE_BASIS.QUOTE, inputs
}) {
  const normalized = String(currency).toUpperCase();
  if (!SUPPORTED_CURRENCIES.includes(normalized)) throw new Error(`Unsupported currency: ${currency}`);
  if (!Object.values(FX_SOURCES).includes(source)) throw new Error(`Unsupported source: ${source}`);
  const rate = Number(rateToCny);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('rateToCny must be a positive number');
  const set = { rateToCny: rate, note: note || '', dateBasis };
  if (providerUpdatedAt) set.providerUpdatedAt = providerUpdatedAt;
  if (syncedAt) set.syncedAt = syncedAt;
  if (inputs) set.inputs = inputs;
  try {
    return await FxRate.findOneAndUpdate(
      { currency: normalized, date: dayStartOf(date), source },
      { $set: set },
      { returnDocument: 'after', upsert: true, runValidators: true }
    );
  } catch (error) {
    if (isLegacyUniqueIndexError(error)) {
      throw new Error('fxrates 仍存在旧的 (currency,date) 唯一索引，同日多来源无法并存；'
        + '请先运行 node server/scripts/migrate-fx-rates.cjs --uri <库> --execute 迁移索引，再恢复 cron-worker 写入（见 DEPLOYMENT.md）');
    }
    throw error;
  }
}

// 旧唯一索引 (currency,date)（无 source）触发的重复键；新索引 (currency,date,source) 的冲突不算。
function isLegacyUniqueIndexError(error) {
  if (!error || error.code !== 11000) return false;
  const keys = error.keyPattern ? Object.keys(error.keyPattern) : null;
  if (keys) return keys.length === 2 && keys.includes('currency') && keys.includes('date');
  return /index:\s+currency_1_date_1(\s|$)/.test(String(error.message));
}

/**
 * 人工录入（沿用既有校验）：按 (币种, 日期, manual) 幂等，不影响同日其他来源。
 * 人工优先级最低：同日有更高优先级来源时手工报价被保留但不被采用（见 getShadowingSources）。
 */
async function upsertRate({ currency, rateToCny, date = new Date(), source = FX_SOURCES.MANUAL, note = '' }) {
  return upsertQuote({ currency, rateToCny, date, source, note });
}

/**
 * 手工报价排序最低（Valet → er-api → H.10 → 人工，Spec 要求）：同日已有更高优先级来源时，
 * 手工报价照常保留，但取值不会采用它。返回该日优先级高于 source 的来源列表（空 = 不被遮蔽）。
 * 注意：仅反映写入时刻；之后才到达的更高优先级来源同样会遮蔽它。
 */
async function getShadowingSources(currency, date, source = FX_SOURCES.MANUAL) {
  const rank = FX_SOURCE_PRIORITY.indexOf(source);
  const list = await getRatesForDate(currency, date);
  return list.filter(item => FX_SOURCE_PRIORITY.indexOf(item.source) < rank).map(item => item.source);
}

// ─────────────── 取值 ───────────────

// 存量记录没有 dateBasis：er-api 的日期是同步日期，其余来源按报价日期。
function basisOf(doc) {
  if (doc.dateBasis) return doc.dateBasis;
  return (doc.source || FX_SOURCES.ER_API) === FX_SOURCES.ER_API ? FX_DATE_BASIS.SYNC : FX_DATE_BASIS.QUOTE;
}

const byPriority = (a, b) => priorityOf(a) - priorityOf(b);
const byDateDesc = (a, b) => new Date(b.date) - new Date(a.date);

function present(doc) {
  const source = doc.source || FX_SOURCES.ER_API;
  return {
    currency: doc.currency,
    date: dateStringOf(doc.date),
    rateToCny: Number(doc.rateToCny),
    source,
    sourceLabel: FX_SOURCE_LABELS[source],
    isBackup: source === FX_SOURCES.ER_API,
    dateBasis: basisOf(doc),
    providerUpdatedAt: doc.providerUpdatedAt || null,
    syncedAt: doc.syncedAt || null,
    inputs: doc.inputs || null,
    note: doc.note || ''
  };
}

/**
 * 一组同币种记录里，取最近可信报价日内优先级最高的一笔；调用方未先过滤可信报价时退回最近的同步日期记录。
 * 剩余调用方：getLatestRateDocs（汇率列表展示 / 维护，可回退同步日期记录）与 getRateAsOf（交易日历读数，只传可信记录）。
 * 估值有效性统一走 evaluateFxRateValidity（#254），同步日期记录绝不作为有效报价。
 */
function selectLatest(docs) {
  const trusted = docs.filter(doc => basisOf(doc) === FX_DATE_BASIS.QUOTE);
  const pool = trusted.length ? trusted : docs;
  if (!pool.length) return null;
  const latestDate = dateStringOf([...pool].sort(byDateDesc)[0].date);
  return [...pool].filter(doc => dateStringOf(doc.date) === latestDate).sort(byPriority)[0];
}

/** 指定币种、实际报价日期：返回按优先级选中的一笔，没有可信同日报价返回 null。 */
async function getRateForDate(currency, date) {
  const list = await getRatesForDate(currency, date);
  return list[0] || null;
}

/** 同日全部可信报价，按 Valet → er-api → H.10 → 人工 排序（供核对来源切换）。 */
async function getRatesForDate(currency, date) {
  const docs = await FxRate.find({ currency: String(currency).toUpperCase(), date: dayStartOf(date) }).lean();
  return docs.filter(doc => basisOf(doc) === FX_DATE_BASIS.QUOTE).sort(byPriority).map(present);
}

/**
 * 日期范围（含端点）内各币种、各实际报价日期的全部可信报价，按优先级排序；一次查库。
 * 返回 Map<'YYYY-MM-DD', { USD?: presented[], CAD?: ..., HKD?: ... }>；与 getRatesForDate 同口径（交易日历批量读取用）。
 */
async function getRatesForRange(from, to, currencies = SUPPORTED_CURRENCIES) {
  const docs = await FxRate.find({
    currency: { $in: currencies.map(c => String(c).toUpperCase()) },
    date: { $gte: dayStartOf(from), $lte: dayStartOf(to) }
  }).lean();
  const result = new Map();
  for (const doc of docs.filter(item => basisOf(item) === FX_DATE_BASIS.QUOTE).sort(byPriority)) {
    const date = dateStringOf(doc.date);
    if (!result.has(date)) result.set(date, {});
    const day = result.get(date);
    (day[doc.currency] = day[doc.currency] || []).push(present(doc));
  }
  return result;
}

/** 截至查询时点最近一个有可信报价的日期，取同日优先级最高的一笔；没有返回 null。 */
async function getRateAsOf(currency, instant = new Date()) {
  const docs = await FxRate.find({ currency: String(currency).toUpperCase(), date: { $lte: instant } }).lean();
  const trusted = docs.filter(doc => basisOf(doc) === FX_DATE_BASIS.QUOTE);
  const picked = selectLatest(trusted);
  return picked ? present(picked) : null;
}

/**
 * 一次读取截至 through 的报价日序列（按日期升序，每日只留一笔：优先可信报价，其次同日最高优先级来源）。
 * 同时保留仅同步日期的旧记录，供统一有效性判断作为 referenceQuote（不会当作有效报价）。
 * 年度比较需按多个候选日反复取「不晚于该日」的汇率，避免逐日把全部历史记录读进内存。
 */
async function getQuoteSeriesAsOf(currency, through = new Date()) {
  const docs = await FxRate.find({ currency: String(currency).toUpperCase(), date: { $lte: through } })
    .select({ currency: 1, date: 1, source: 1, rateToCny: 1, dateBasis: 1 }).sort({ date: 1 }).lean();
  const byDate = new Map();
  for (const doc of docs) {
    const date = dateStringOf(doc.date);
    const current = byDate.get(date);
    if (!current) {
      byDate.set(date, doc);
      continue;
    }
    const trusted = basisOf(doc) === FX_DATE_BASIS.QUOTE;
    const currentTrusted = basisOf(current) === FX_DATE_BASIS.QUOTE;
    if (trusted !== currentTrusted ? trusted : priorityOf(doc) < priorityOf(current)) byDate.set(date, doc);
  }
  return [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, doc]) => present(doc));
}

// 历史回填后全表有数万条：先只读近期，任一币种近期没有可信报价时才读全表。
const RECENT_LOOKBACK_DAYS = 60;

/** 近 60 天内按币种归组；任一币种近期没有可信报价时回退全量，避免把整个历史读进内存。 */
async function groupedDocsByCurrency(through, since) {
  let docs = await FxRate.find({ date: { $gte: since, $lte: through } }).lean();
  const covered = new Set(docs.filter(doc => basisOf(doc) === FX_DATE_BASIS.QUOTE).map(doc => doc.currency));
  if (covered.size < SUPPORTED_CURRENCIES.length) docs = await FxRate.find({ date: { $lte: through } }).lean();
  const grouped = new Map();
  for (const doc of docs) {
    if (!grouped.has(doc.currency)) grouped.set(doc.currency, []);
    grouped.get(doc.currency).push(doc);
  }
  return grouped;
}

/** getLatestRateDocs 的数据源：截至 now 的近 60 天记录，回退全量后各币种取最近记录。 */
async function latestDocsByCurrency(now) {
  const since = new Date(new Date(now).getTime() - RECENT_LOOKBACK_DAYS * 86400000);
  const grouped = await groupedDocsByCurrency(now, since);
  const result = new Map();
  for (const currency of SUPPORTED_CURRENCIES) {
    const picked = selectLatest(grouped.get(currency) || []);
    if (picked) result.set(currency, picked);
  }
  return result;
}

/**
 * 估值读取的统一数据源：按估值日（家庭时区当日）一次读取各币种报价记录（近 60 天，缺覆盖时回退全量），
 * 交给统一有效性判断。返回 Map<currency, 原始记录[]>；完全没有记录的币种不出现。
 */
async function latestSeriesByCurrency(now) {
  const requiredDate = marketDate(now, householdTimeZone());
  const through = new Date(`${requiredDate}T00:00:00.000Z`);
  const throughEnd = new Date(through.getTime() + 86400000 - 1);
  const since = new Date(through.getTime() - RECENT_LOOKBACK_DAYS * 86400000);
  return groupedDocsByCurrency(throughEnd, since);
}

async function evaluateLatestRateQuotes(now) {
  const requiredDate = marketDate(now, householdTimeZone());
  const grouped = await latestSeriesByCurrency(now);
  const result = new Map();
  for (const [currency, docs] of grouped) {
    if (!docs.length) continue;
    const evaluation = evaluateFxRateValidity({
      quotes: docs.map(present),
      requiredDate,
      cutoff: now
    });
    result.set(currency, evaluation);
  }
  return result;
}

const quoteWithDirection = quote => (quote ? { ...quote, rateDirection: FX_RATE_DIRECTION.TO_CNY } : null);

/**
 * 统一的有效性字段（rateStatus / requiredDate / referenceQuote / rateDirection），
 * 家庭总览、账户详情与家庭日终共用这一份；缺省状态按 rateToCny 是否为空推出。
 */
function rateDetailOf(quote) {
  const rateStatus = quote?.rateStatus
    ?? (quote?.rateToCny == null ? FX_RATE_STATUS.MISSING : FX_RATE_STATUS.CURRENT);
  return {
    rateStatus,
    requiredDate: quote?.requiredDate ?? null,
    referenceQuote: quoteWithDirection(quote?.referenceQuote),
    rateDirection: quote?.rateDirection ?? FX_RATE_DIRECTION.TO_CNY
  };
}

/** 统一有效性结果 → 估值报价对象（current/carried 带采用报价；overdue/missing 数值为空、旧报价仅作 referenceQuote）。 */
function rateQuoteOutput(currency, evaluation) {
  const detail = rateDetailOf({
    rateStatus: evaluation.status,
    requiredDate: evaluation.requiredDate,
    referenceQuote: evaluation.referenceQuote,
    rateToCny: evaluation.quote ? evaluation.quote.rateToCny : null
  });
  if (evaluation.quote) {
    return { ...quoteWithDirection(evaluation.quote), ...detail };
  }
  return {
    currency,
    date: null,
    rateToCny: null,
    source: null,
    sourceLabel: null,
    isBackup: false,
    dateBasis: null,
    providerUpdatedAt: null,
    syncedAt: null,
    inputs: null,
    note: '',
    ...detail
  };
}

/**
 * 估值入口报价补全（#255）：已读取报价 + 本次用到但完全没有记录的币种（走同一有效性判断合成 missing，
 * requiredDate 同规则取最近已到截止点的 Valet 发布日，回退估值日；referenceQuote 为空）。
 * 保持 getLatestRateQuotes 的省略约定不变；人民币（CNY）不列参考汇率。
 * @param {Object} quotes getLatestRateQuotes 结果
 * @param {Iterable<string>} currencies 本次估值用到的币种
 * @param {Date} now 查询时点
 */
function completeLatestRateQuotes(quotes, currencies, now = new Date()) {
  const requiredDate = marketDate(now, householdTimeZone());
  const result = { ...quotes };
  for (const currency of new Set(currencies)) {
    if (result[currency] || currency === 'CNY' || !SUPPORTED_CURRENCIES.includes(currency)) continue;
    result[currency] = rateQuoteOutput(currency, evaluateFxRateValidity({ quotes: [], requiredDate, cutoff: now }));
  }
  return result;
}

/** 各外币对 CNY 最新有效汇率；只含 current / carried，缺失、过期与仅同步日期记录不返回。 */
async function getLatestRates(now = new Date()) {
  const evaluations = await evaluateLatestRateQuotes(now);
  const result = {};
  for (const [currency, evaluation] of evaluations) {
    if (evaluation.status === FX_RATE_STATUS.CURRENT || evaluation.status === FX_RATE_STATUS.CARRIED) {
      result[currency] = Number(evaluation.quote.rateToCny);
    }
  }
  return result;
}

/**
 * 估值取汇率的唯一入口（#254，Spec #253）：按币种在查询时点判断有效性，家庭总览、券商账户详情共用（#255）。
 * 保留币种、汇率、实际报价日期、来源与折算方向（rateDirection: 'toCny' = 1 外币折 X CNY）。
 * current：同日有效报价；carried：仍有效的沿用（保留原报价日与来源）；
 * overdue / missing：rateToCny/date/source 为空，requiredDate 为不晚于估值日的最近一个已到 16:30 多伦多截止点的
 * Valet 发布日（找不到时回退估值日；与 evaluateFxRateValidity 同一规则），旧报价仅在 referenceQuote（sync 记录明确 dateBasis:'sync'）。
 * 完全没有记录的币种不出现；人民币恒为 1，不在此返回。
 */
async function getLatestRateQuotes(now = new Date()) {
  const evaluations = await evaluateLatestRateQuotes(now);
  const result = {};
  for (const [currency, evaluation] of evaluations) result[currency] = rateQuoteOutput(currency, evaluation);
  return result;
}

/** 最新汇率详情（含日期与来源，前端展示 / 维护用）。 */
async function getLatestRateDocs(now = new Date()) {
  const latest = await latestDocsByCurrency(now);
  return SUPPORTED_CURRENCIES.filter(c => latest.has(c)).map(c => latest.get(c));
}

// ─────────────── 采集：Valet ───────────────

/** 纯函数：同日 Valet 序列 → 各币种折算。缺项币种不出现在 rates。 */
function convertValetDay(series) {
  const cny = series.FXCNYCAD;
  const rates = {};
  const inputs = {};
  if (cny) {
    rates.CAD = 1 / cny; inputs.CAD = { FXCNYCAD: cny };
    if (series.FXUSDCAD) { rates.USD = series.FXUSDCAD / cny; inputs.USD = { FXUSDCAD: series.FXUSDCAD, FXCNYCAD: cny }; }
    if (series.FXHKDCAD) { rates.HKD = series.FXHKDCAD / cny; inputs.HKD = { FXHKDCAD: series.FXHKDCAD, FXCNYCAD: cny }; }
  }
  return { rates, inputs };
}

function datesBetween(from, to) {
  const dates = [];
  for (let d = dayjs(from); !d.isAfter(dayjs(to)); d = d.add(1, 'day')) dates.push(d.format('YYYY-MM-DD'));
  return dates;
}

/**
 * 按明确日期范围读取 Valet，同日加元报价折算后按报价日 d 入库。
 * @returns {{from,to,days:[{date,saved:string[],missing:string[]}],unpublishedDates:string[]}}
 *   unpublishedDates：范围内 Valet 没有观测行的日期（停发日 / 尚未发布），不写库。
 */
async function collectValetRange({ from, to, http, now = new Date(), retry } = {}) {
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || from > to) throw new Error('from/to must be YYYY-MM-DD with from <= to');
  const observations = await valetFetcher.fetchObservations(from, to, { http, retry });
  const days = [];
  for (const row of [...observations].sort((a, b) => a.d.localeCompare(b.d))) {
    if (row.d < from || row.d > to) continue;
    const { rates, inputs } = convertValetDay(row.series);
    const saved = [];
    for (const currency of SUPPORTED_CURRENCIES) {
      if (rates[currency] === undefined) continue;
      await upsertQuote({
        currency, date: row.d, source: FX_SOURCES.VALET, rateToCny: rates[currency],
        syncedAt: now, inputs: inputs[currency], note: `valet ${row.d}`
      });
      saved.push(currency);
    }
    days.push({ date: row.d, saved, missing: SUPPORTED_CURRENCIES.filter(c => !saved.includes(c)) });
  }
  const seen = new Set(days.map(item => item.date));
  logger.info('FX_VALET_RANGE_DONE', { from, to, days: days.length });
  return { from, to, days, unpublishedDates: datesBetween(from, to).filter(date => !seen.has(date)) };
}

// ─────────────── 采集：er-api ───────────────

// perCny = 1 CNY 折合多少外币；取倒数得到「1 外币 = X CNY」（TASK-051）。
function invertRates(rates, currencies) {
  const result = {};
  for (const currency of currencies) {
    const perCny = Number(rates[currency]);
    if (!Number.isFinite(perCny) || perCny <= 0) {
      throw new Error(`FxRate provider returned invalid rate for ${currency}: ${rates[currency]}`);
    }
    result[currency] = 1 / perCny;
  }
  return result;
}

/** 从公开源采集（CNY base，已取倒数）。返回 { USD, CAD, HKD }；失败 / 值非法抛错。 */
async function fetchFromProvider(http) {
  const { rates } = await erApiFetcher.fetchLatest({ http });
  return invertRates(rates, SUPPORTED_CURRENCIES);
}

/**
 * 拉取 er-api 备份并为指定币种入库。批次日期 = time_last_update_utc 的多伦多日期，旧批次只归入原日期。
 * 供应商未给更新时间时退回 fallbackDate 并标为 sync（不参与同日取值）。
 */
async function collectErApiBackup({ currencies = SUPPORTED_CURRENCIES, http, now = new Date(), retry, fallbackDate } = {}) {
  const { rates, timeLastUpdateUtc } = await erApiFetcher.fetchLatest({ http, retry });
  const converted = invertRates(rates, currencies);
  const hasBatch = Boolean(timeLastUpdateUtc);
  const batchDate = hasBatch ? toBatchDate(timeLastUpdateUtc) : dateStringOf(fallbackDate || now);
  const providerUpdatedAt = hasBatch ? new Date(timeLastUpdateUtc) : undefined;
  const saved = [];
  for (const currency of currencies) {
    await upsertQuote({
      currency, date: batchDate, source: FX_SOURCES.ER_API, rateToCny: converted[currency],
      providerUpdatedAt, syncedAt: now, dateBasis: hasBatch ? FX_DATE_BASIS.QUOTE : FX_DATE_BASIS.SYNC,
      note: hasBatch ? `er-api batch ${batchDate}` : `auto-sync ${batchDate}`
    });
    saved.push(currency);
  }
  logger.info('FX_ER_API_BACKUP_DONE', { batchDate, count: saved.length });
  return { batchDate, providerUpdatedAt: providerUpdatedAt || null, syncedAt: now, saved };
}

/**
 * 一轮采集：Valet 日期范围；范围末日（当日）仍缺 Valet 的币种自动拉 er-api 备份。
 * 调度与漏采恢复（#130）、历史回填（#131）复用本函数的两个组成部分。
 */
async function collectDailyRates({ from, to, valetHttp, erApiHttp, now = new Date(), retry } = {}) {
  const valet = await collectValetRange({ from, to, http: valetHttp, now, retry });
  const lastDay = valet.days.find(item => item.date === to);
  const missing = lastDay ? lastDay.missing : SUPPORTED_CURRENCIES;
  const backup = missing.length
    ? await collectErApiBackup({ currencies: missing, http: erApiHttp, now, retry, fallbackDate: to })
    : { batchDate: null, providerUpdatedAt: null, syncedAt: null, saved: [] };
  return { valet, backup };
}

/** 采集并入库最新汇率（手动入口 POST /api/family/fx/sync）：er-api，按供应商批次日期归档。 */
async function syncLatestRates({ date = new Date(), http, now = new Date() } = {}) {
  const result = await collectErApiBackup({ http, now, fallbackDate: date });
  const docs = await FxRate.find({ date: dayStartOf(result.batchDate), source: FX_SOURCES.ER_API }).lean();
  const upserted = SUPPORTED_CURRENCIES
    .map(currency => docs.find(doc => doc.currency === currency))
    .filter(Boolean)
    .map(doc => ({ currency: doc.currency, rateToCny: doc.rateToCny, date: doc.date }));
  logger.info('FX_RATE_SYNC_DONE', { date: result.batchDate, count: upserted.length });
  return upserted;
}

module.exports = {
  SUPPORTED_CURRENCIES,
  toBatchDate,
  upsertQuote,
  upsertRate,
  getShadowingSources,
  getRateForDate,
  getRatesForDate,
  getRatesForRange,
  getRateAsOf,
  getQuoteSeriesAsOf,
  getLatestRates,
  getLatestRateQuotes,
  getLatestRateDocs,
  rateDetailOf,
  completeLatestRateQuotes,
  convertValetDay,
  collectValetRange,
  collectErApiBackup,
  collectDailyRates,
  syncLatestRates,
  fetchFromProvider
};
