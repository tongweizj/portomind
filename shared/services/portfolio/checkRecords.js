// 组合检查记录（#262）：
// - 手动检查按当前成员账户、最新行情与参考汇率计算统一检查快照并落库；
// - 列表按检查时间倒序，详情读取保存当时的快照，不随之后行情、配置或成员变化重算；
// - 手动检查只写 PortfolioCheckRecord，不写 RebalanceRecord / AlertEvent / Transaction（不生成 RB-12、不写流水）。
// 复查到期（#263）与日终巡检生成（#265）后续接入；此处预留 source=DAILY 与 reviewedAt 字段与读取展示。

const mongoose = require('mongoose');
const Portfolio = require('../../models/portfolio');
const PortfolioCheckRecord = require('../../models/portfolioCheckRecord');
const SourceAccount = require('../../models/sourceAccount');
const Asset = require('../../models/asset');
const fxRateService = require('../fxRate.service');
const { valueAccounts } = require('../familySummary.service');
const { formatPortfolioStrategy } = require('./strategy');
const { householdTimeZone } = require('../../utils/marketTime');

const SOURCE_MANUAL = 'MANUAL';
const SOURCE_DAILY = 'DAILY';
const CLASS_ORDER = Object.freeze(['equity', 'bond', 'gold', 'cash']);
const CLASS_LABELS = Object.freeze({ equity: '股票类', bond: '债券类', gold: '黄金类', cash: '现金' });
const RULE_LABELS = Object.freeze({ absolute: '绝对偏离', relative: '相对偏离', interval: '定期复查' });
const RATIO_TOLERANCE = 1e-9;

function businessError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function round2(value) {
  return value == null ? null : Number(value.toFixed(2));
}

function round4(value) {
  return value == null ? null : Number(value.toFixed(4));
}

function display1(value) {
  return Number(value).toFixed(1);
}

/** 规则与目标配置的固定读数（真实复查日期由 #263 接入；最近一次提醒与日终记录由 #265 接入）。 */
function reviewPlaceholder(strategy) {
  if (!Array.isArray(strategy?.targets) || strategy.targets.length === 0) {
    return { label: '尚未启用', note: '请先设置目标配置' };
  }
  const interval = strategy.rules?.interval;
  if (!interval?.enabled) {
    return { label: '未启用', note: '定期复查条件已关闭' };
  }
  return { label: `每 ${interval.value} 天`, note: '定期复查已开启' };
}

/** 换算因子：1 单位 from → to（to 为组合默认币种）；CNY 恒为 1，缺汇率返回 null。 */
function conversionFactor(from, to, fxQuotes) {
  if (from === to) return 1;
  const fromRate = from === 'CNY' ? 1 : Number(fxQuotes?.[from]?.rateToCny);
  const toRate = to === 'CNY' ? 1 : Number(fxQuotes?.[to]?.rateToCny);
  if (!Number.isFinite(fromRate) || fromRate <= 0 || !Number.isFinite(toRate) || toRate <= 0) return null;
  return fromRate / toRate;
}

/**
 * 纯函数：根据组合策略、当前成员持仓/现金、汇率与资产元数据生成不可变检查快照。
 * - 计价货币为组合默认币种；收益与现金按参考汇率折算；
 * - 分母存在缺价、缺汇率、缺现金或账本缺项时保留已知金额，实际占比/偏离为 null（暂无法判断）；
 * - 大类模式下未分类持仓归入现金类（与现金一并按大类展示）；
 * - 偏离严格超过阈值才命中；目标 0% 跳过相对偏离；禁用规则不命中。
 */
function buildCheckSnapshot({
  portfolio,
  strategy,
  holdings = [],
  cash = [],
  fxQuotes = {},
  assetMeta = {},
  source = SOURCE_MANUAL,
  timeZone = householdTimeZone(),
  checkedAt = new Date()
}) {
  const currency = portfolio?.currency || 'CAD';
  const rules = {
    absolute: { enabled: Boolean(strategy?.rules?.absolute?.enabled), value: Number(strategy?.rules?.absolute?.value ?? 0) },
    relative: { enabled: Boolean(strategy?.rules?.relative?.enabled), value: Number(strategy?.rules?.relative?.value ?? 0) },
    interval: { enabled: Boolean(strategy?.rules?.interval?.enabled), value: Number(strategy?.rules?.interval?.value ?? 0) }
  };
  const targets = Array.isArray(strategy?.targets) ? strategy.targets : [];
  const hasTargets = targets.length > 0;
  const level = strategy?.activeLevel || (hasTargets
    ? (targets.some(target => target.level === 'asset_class') ? 'asset_class' : 'asset')
    : 'asset_class');

  const missing = [];
  const addMissing = text => {
    if (text && !missing.includes(text)) missing.push(text);
  };

  const buckets = new Map();
  const bucketOf = key => {
    if (!buckets.has(key)) buckets.set(key, { key, value: 0, unknown: false });
    return buckets.get(key);
  };
  let totalKnown = 0;

  for (const holding of holdings) {
    const symbol = String(holding.symbol || '').toUpperCase();
    const asset = assetMeta[symbol] || {};
    const holdingCurrency = holding.currency || asset.currency || 'UNKNOWN';
    const assetClass = CLASS_ORDER.includes(asset.assetClass) ? asset.assetClass : 'cash';
    const key = level === 'asset_class' ? assetClass : (symbol || 'UNKNOWN');
    const bucket = bucketOf(key);
    if (holding.marketValue == null || holding.missingReason) {
      bucket.unknown = true;
      addMissing(`${symbol || key}（${holdingCurrency}）${holding.missingReason || '缺少估值依据'}`);
      if (Number.isFinite(holding.knownValue)) {
        const factor = conversionFactor(holdingCurrency, currency, fxQuotes);
        if (factor != null) {
          bucket.value += holding.knownValue * factor;
          totalKnown += holding.knownValue * factor;
        }
      }
      continue;
    }
    const factor = conversionFactor(holdingCurrency, currency, fxQuotes);
    if (factor == null) {
      bucket.unknown = true;
      addMissing(`${holdingCurrency} 缺少 ${holdingCurrency} → ${currency} 参考汇率`);
      continue;
    }
    const converted = holding.marketValue * factor;
    bucket.value += converted;
    totalKnown += converted;
  }

  for (const cashRow of cash) {
    const cashCurrency = cashRow.currency || 'UNKNOWN';
    const key = level === 'asset_class' ? 'cash' : 'CASH';
    const bucket = bucketOf(key);
    if (cashRow.balance == null) {
      bucket.unknown = true;
      addMissing(`${cashCurrency} 现金余额无法确定`);
      if (Number.isFinite(cashRow.knownBalance)) {
        const factor = conversionFactor(cashCurrency, currency, fxQuotes);
        if (factor != null) {
          bucket.value += cashRow.knownBalance * factor;
          totalKnown += cashRow.knownBalance * factor;
        }
      }
      continue;
    }
    const factor = conversionFactor(cashCurrency, currency, fxQuotes);
    if (factor == null) {
      bucket.unknown = true;
      addMissing(`${cashCurrency} 缺少 ${cashCurrency} → ${currency} 参考汇率`);
      continue;
    }
    const converted = cashRow.balance * factor;
    bucket.value += converted;
    totalKnown += converted;
  }

  const targetMap = new Map();
  for (const target of targets) {
    const key = level === 'asset_class'
      ? String(target.symbol || '').toLowerCase()
      : String(target.symbol || '').toUpperCase();
    targetMap.set(key, Number(target.targetRatio));
  }

  let keys;
  if (level === 'asset_class') {
    keys = CLASS_ORDER.filter(key => buckets.has(key) || targetMap.has(key));
  } else {
    const targetKeys = [...targetMap.keys()];
    const extraKeys = [...buckets.keys()].filter(key => !targetMap.has(key)).sort();
    keys = hasTargets ? [...targetKeys, ...extraKeys] : extraKeys;
  }

  const actualAvailable = missing.length === 0 && totalKnown > 0;
  const rows = keys.map(key => {
    const bucket = buckets.get(key) || { value: 0, unknown: false };
    const target = hasTargets ? (targetMap.has(key) ? targetMap.get(key) : 0) : null;
    const actualRaw = actualAvailable ? bucket.value / totalKnown * 100 : null;
    const deltaRaw = target != null && actualRaw != null ? actualRaw - target : null;
    const relativeRaw = deltaRaw != null && target > 0 ? Math.abs(deltaRaw) / target * 100 : null;
    const hits = [];
    if (deltaRaw != null && rules.absolute.enabled
      && Math.abs(deltaRaw) - rules.absolute.value > RATIO_TOLERANCE) hits.push('absolute');
    if (relativeRaw != null && rules.relative.enabled
      && relativeRaw - rules.relative.value > RATIO_TOLERANCE) hits.push('relative');
    const asset = assetMeta[key];
    const name = level === 'asset_class'
      ? CLASS_LABELS[key] || key
      : key === 'CASH' ? '现金' : asset?.name || key;
    return {
      symbol: key,
      name,
      market: level === 'asset' && key !== 'CASH' ? asset?.market || null : null,
      currency,
      target,
      actual: round4(actualRaw),
      delta: round4(deltaRaw),
      relative: round4(relativeRaw),
      hits,
      value: round2(bucket.value)
    };
  });

  const triggers = [];
  for (const row of rows) {
    for (const hit of row.hits) {
      const absolute = hit === 'absolute';
      const reading = absolute
        ? `${row.delta > 0 ? '超配' : '低配'} ${display1(Math.abs(row.delta))} 个百分点`
        : `${display1(row.relative)}%`;
      const threshold = absolute ? rules.absolute.value : rules.relative.value;
      const rule = `超过 ${threshold}${absolute ? ' 个百分点' : '%'}`;
      triggers.push({
        name: row.name,
        label: RULE_LABELS[hit],
        reading,
        rule,
        cause: `${row.name} ${absolute ? '' : '相对偏离 '}${reading}，${rule}`
      });
    }
  }

  let verdict;
  if (!hasTargets) verdict = '未设置目标配置';
  else if (missing.length || !totalKnown) verdict = '暂无法判断';
  else if (!rules.absolute.enabled && !rules.relative.enabled) verdict = '未启用偏离阈值';
  else if (rows.some(row => row.hits.length > 0)) verdict = '存在超阈项目';
  else verdict = '未超阈';

  return {
    source,
    checkedAt: new Date(checkedAt).toISOString(),
    timeZone,
    currency,
    level,
    hasTargets,
    rules,
    rows,
    triggers,
    total: round2(totalKnown),
    missing,
    verdict,
    review: reviewPlaceholder(strategy),
    reviewDue: false
  };
}

/** 读取组合当前成员账户与最新估值输入。 */
async function loadCheckInputs(portfolio, strategy, now) {
  const accounts = await SourceAccount.find({ portfolioId: portfolio._id }).sort({ _id: 1 }).lean();
  const readings = accounts.length ? await valueAccounts(accounts, now) : [];

  const holdingsMap = new Map();
  const cashMap = new Map();
  for (const reading of readings) {
    for (const holding of reading.holdings || []) {
      const currency = holding.currency || 'UNKNOWN';
      const key = `${holding.symbol}|${currency}`;
      const current = holdingsMap.get(key) || {
        symbol: holding.symbol, currency, marketValue: 0, unknown: false, missingReason: null
      };
      if (holding.marketValue == null) {
        current.unknown = true;
        current.missingReason = (reading.unvalued || []).find(item => item.symbol === holding.symbol && (item.currency || 'UNKNOWN') === currency)?.reason === 'LEDGER_INVALID'
          ? '账本无法推算持仓'
          : '缺少最新报价';
      } else {
        current.marketValue += holding.marketValue;
      }
      holdingsMap.set(key, current);
    }
    for (const cashRow of reading.cash || []) {
      const currency = cashRow.currency || 'UNKNOWN';
      const current = cashMap.get(currency) || { currency, balance: 0, unknown: false };
      if (cashRow.balance == null) current.unknown = true;
      else current.balance += cashRow.balance;
      cashMap.set(currency, current);
    }
  }
  const holdings = [...holdingsMap.values()].map(item => ({
    symbol: item.symbol,
    currency: item.currency,
    marketValue: item.unknown ? null : item.marketValue,
    knownValue: item.marketValue,
    missingReason: item.missingReason
  }));
  const cash = [...cashMap.values()].map(item => ({
    currency: item.currency,
    balance: item.unknown ? null : item.balance,
    knownBalance: item.balance
  }));

  const usedCurrencies = new Set([
    ...holdings.map(item => item.currency),
    ...cash.map(item => item.currency),
    portfolio.currency
  ].filter(Boolean));
  const fetchedQuotes = await fxRateService.getLatestRateQuotes(now);
  const fxQuotes = fxRateService.completeLatestRateQuotes(fetchedQuotes, usedCurrencies, now);

  const symbolSet = new Set(holdings.map(item => item.symbol).filter(Boolean));
  if (strategy?.activeLevel === 'asset') {
    for (const target of strategy.targets || []) {
      if (target.symbol !== 'CASH') symbolSet.add(String(target.symbol).toUpperCase());
    }
  }
  const assets = symbolSet.size
    ? await Asset.find({ symbol: { $in: [...symbolSet] } }).select('symbol name market assetClass').lean()
    : [];
  const assetMeta = Object.fromEntries(assets.map(asset => [String(asset.symbol).toUpperCase(), asset]));

  return { holdings, cash, fxQuotes, assetMeta };
}

function serializeRecord(doc) {
  const snapshot = doc.snapshot || {};
  const reviewedAt = doc.reviewedAt ? new Date(doc.reviewedAt).toISOString() : null;
  const reasonSummary = (snapshot.triggers || []).map(trigger => trigger.cause).filter(Boolean).join(' · ')
    || snapshot.verdict || doc.verdict || '';
  return {
    id: String(doc._id),
    portfolioId: String(doc.portfolioId),
    source: doc.source,
    checkedAt: new Date(doc.checkedAt).toISOString(),
    timeZone: doc.timeZone,
    title: doc.title,
    verdict: doc.verdict || snapshot.verdict || '',
    reasonSummary,
    reviewedAt,
    reviewed: Boolean(reviewedAt),
    snapshot
  };
}

async function requirePortfolio(portfolioId) {
  if (!mongoose.Types.ObjectId.isValid(portfolioId)) {
    throw businessError(400, 'INVALID_PORTFOLIO_ID', '组合 id 无效');
  }
  const portfolio = await Portfolio.findById(portfolioId).lean();
  if (!portfolio) throw businessError(404, 'PORTFOLIO_NOT_FOUND', '组合不存在');
  return portfolio;
}

async function createCheckRecord({ portfolioId, source, checkedAt, timeZone, title, snapshot }) {
  const doc = await PortfolioCheckRecord.create({
    portfolioId,
    source,
    checkedAt,
    timeZone,
    title,
    verdict: snapshot.verdict,
    reviewedAt: null,
    snapshot
  });
  return serializeRecord(doc.toObject ? doc.toObject() : doc);
}

/** 手动检查配置偏离：计算快照并保存一条 MANUAL 记录（不生成 RB-12 / 建议 / 流水）。 */
async function runManualCheck(portfolioId, { now = new Date(), timeZone = householdTimeZone() } = {}) {
  const portfolio = await requirePortfolio(portfolioId);
  const strategy = formatPortfolioStrategy(portfolio);
  const inputs = await loadCheckInputs(portfolio, strategy, now);
  const snapshot = buildCheckSnapshot({
    portfolio, strategy, ...inputs, source: SOURCE_MANUAL, timeZone, checkedAt: now
  });
  return createCheckRecord({
    portfolioId: portfolio._id,
    source: SOURCE_MANUAL,
    checkedAt: now,
    timeZone,
    title: '手动检查配置偏离',
    snapshot
  });
}

async function listCheckRecords(portfolioId, { page = 1, pageSize = 20 } = {}) {
  const portfolio = await requirePortfolio(portfolioId);
  const p = Math.max(Number.parseInt(page, 10) || 1, 1);
  const size = Math.min(Math.max(Number.parseInt(pageSize, 10) || 20, 1), 100);
  const [total, docs] = await Promise.all([
    PortfolioCheckRecord.countDocuments({ portfolioId: portfolio._id }),
    PortfolioCheckRecord.find({ portfolioId: portfolio._id })
      .sort({ checkedAt: -1, _id: -1 })
      .skip((p - 1) * size)
      .limit(size)
      .lean()
  ]);
  return { total, data: docs.map(serializeRecord) };
}

async function getCheckRecord(portfolioId, recordId) {
  const portfolio = await requirePortfolio(portfolioId);
  if (!mongoose.Types.ObjectId.isValid(recordId)) {
    throw businessError(400, 'INVALID_CHECK_RECORD_ID', '检查记录 id 无效');
  }
  const doc = await PortfolioCheckRecord.findOne({ _id: recordId, portfolioId: portfolio._id }).lean();
  if (!doc) throw businessError(404, 'CHECK_RECORD_NOT_FOUND', '检查记录不存在');
  return serializeRecord(doc);
}

async function getOperationAdviceSummary(portfolioId) {
  const portfolio = await requirePortfolio(portfolioId);
  const strategy = formatPortfolioStrategy(portfolio);
  const configured = strategy.targets.length > 0;
  const targetConfig = configured
    ? {
      configured: true,
      level: strategy.activeLevel,
      count: strategy.targets.length,
      label: strategy.activeLevel === 'asset_class' ? '按资产大类' : '按单项资产',
      note: `${strategy.targets.length} 项 · 合计 100%`
    }
    : {
      configured: false,
      level: null,
      count: 0,
      label: '未设置',
      note: '设置后开始监控配置偏离'
    };
  const latestDaily = await PortfolioCheckRecord.findOne({ portfolioId: portfolio._id, source: SOURCE_DAILY })
    .sort({ checkedAt: -1, _id: -1 }).lean();
  return {
    timeZone: householdTimeZone(),
    targetConfig,
    review: reviewPlaceholder(strategy),
    latestReminder: latestDaily ? {
      id: String(latestDaily._id),
      checkedAt: new Date(latestDaily.checkedAt).toISOString(),
      title: latestDaily.title,
      verdict: latestDaily.verdict || ''
    } : null
  };
}

module.exports = {
  SOURCE_MANUAL,
  SOURCE_DAILY,
  CLASS_LABELS,
  reviewPlaceholder,
  buildCheckSnapshot,
  runManualCheck,
  createCheckRecord,
  listCheckRecords,
  getCheckRecord,
  getOperationAdviceSummary,
  serializeRecord
};
