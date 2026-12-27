// server/services/familySummary.service.js
// 家庭层汇总（PRD §3，FAM-01/02/04；TASK-120 起按券商账户取数）。
// - FAM-01：以 RMB 折算的家庭总资产 + USD/CAD/CNY/HKD 各自金额分桶（HKD 单列）；
// - FAM-02：按组合贡献分解（各组合市值、占家庭比例，RMB 基准）；
// - FAM-04：最近交易与再平衡动态。
//
// 口径约定：
// - 总资产、币种分桶与组合贡献 = 持仓市值 + 现金；现金取交易日口径余额（summarizeCash().balance，不是已结算余额：
//   手工成交没有结算日，用已结算余额会让买股的钱与股票双计）。负现金照实计入，另列入 negativeCash；
// - 覆盖全部券商账户，每户一次：含未分配账户，也含归档组合的成员账户；
// - 账户内保持原币种记账，折算仅在此处发生（裁决 #1）；汇率取最新 FxRate（对 CNY），CNY 恒为 1；
// - 合计以（账户, 币种）为最小单位：其中任一持仓缺最新价或账本不成立、现金缺金额，或该币种缺汇率，
//   则该单位不计入总额并列入 missing（宁可少报不可错报）。最小单位与组合无关，因此调整归属不改变家庭总额；
// - 有持仓或现金却没有任何可计入的金额时，总额、该币种的金额或折算值为 null，不给出 0；
// - 组合贡献只要含一个缺项，折算值即为 null。

const Portfolio = require('../models/portfolio');
const RebalanceRecord = require('../models/rebalanceRecord');
const { withSuperseded } = require('./rebalance/recorder');
const SourceAccount = require('../models/sourceAccount');
const Transaction = require('../models/transaction');
const { displayName } = require('./brokerageAccount.service');
const fxRateService = require('./fxRate.service');
const marketData = require('./marketData.service');
const { aggregateAccounts } = require('./transaction/accountAggregate');
const { readAccountLedgers, requireAccount, summarizeCash, symbolsOf } = require('./transaction/accountLedger');
const { visibleQuery } = require('./transaction/visibility');
const { isActive } = require('./transaction/accountOpening');
const { stalePricesOf } = require('./transaction/positionCalculator');
const { marketDate, householdTimeZone } = require('../utils/marketTime');

const RECENT_LIMIT = 10;
const UNASSIGNED_NAME = '未分配账户';

/**
 * 纯函数：持仓与现金余额 → 按币种聚合的资产桶（不舍入，由 buildFamilySummary 合计后统一舍入）。
 * 桶内任一持仓缺价或现金缺金额 → 该桶 null。
 * @param {object[]} positions [{ currency, marketValue }]
 * @param {object[]} [cash] summarizeCash 的结果 [{ currency, balance }]
 */
function buildCurrencyBuckets(positions = [], cash = []) {
  const buckets = {};
  const add = (known, amount) => {
    const currency = known || 'UNKNOWN';
    if (amount == null || buckets[currency] === null) buckets[currency] = null;
    else buckets[currency] = (buckets[currency] || 0) + amount;
  };
  for (const { currency, marketValue } of positions) add(currency, marketValue);
  for (const { currency, balance } of cash) add(currency, balance);
  return buckets;
}

/**
 * 有持仓而账本没有该币种现金记录的币种：结单列全了现金才是有依据的零，否则现金未知（余额 null）。
 * 与家庭资产日历（householdDay/ledger.js）同一口径：未知不按 0 计，该币种桶（持仓与现金）整体为 null。
 */
function withUnknownCash(positions, cash, cashComplete) {
  const cashed = new Set(cash.map(row => row.currency));
  const added = [...new Set(positions.map(item => item.currency).filter(Boolean))]
    .filter(currency => !cashed.has(currency))
    .map(currency => ({ currency, balance: cashComplete ? 0 : null }));
  return added.length ? [...cash, ...added].sort((a, b) => a.currency.localeCompare(b.currency)) : cash;
}

/**
 * 纯函数：单个账户账本计入家庭总资产的读数。家庭总览与迁移核对共用，口径只有这一份。
 * 传入 options.account（账户文档）时按「现金缺依据 → 未知」补现金行（家庭总览、账户估值）；不传则保持只读流水现金（迁移核对）。
 */
function valueLedger(accountId, transactions, latestPrices, { account } = {}) {
  const { positions, issues } = aggregateAccounts(new Map([[accountId, transactions]]), latestPrices);
  const read = summarizeCash(transactions);
  const cash = account ? withUnknownCash(positions, read, Boolean(isActive(account.opening) && account.opening.cashComplete)) : read;
  return { positions, issues, cash, buckets: buildCurrencyBuckets(positions, cash) };
}

const money = value => (value === null ? null : Number(value.toFixed(2)));

/** 最新估值里人民币恒为 1（#255）：报价状态为 current、无需报价日与参考报价。 */
const cnyRateQuote = requiredDate => ({
  currency: 'CNY', date: null, rateToCny: 1, source: null, sourceLabel: null, isBackup: false, dateBasis: null,
  rateStatus: 'current', requiredDate, referenceQuote: null, rateDirection: 'toCny'
});

/** 缺汇率项附上报价状态、所需报价日、仅供参考报价与折算方向（与 fxRateQuotes / byCurrency 同一份）。 */
function rateDetailOf(item, quotes) {
  const quote = quotes[item.currency];
  if (!quote) return {};
  return {
    rateStatus: quote.rateStatus ?? (quote.rateToCny == null ? 'missing' : 'current'),
    requiredDate: quote.requiredDate ?? null,
    referenceQuote: quote.referenceQuote ?? null,
    rateDirection: quote.rateDirection ?? 'toCny'
  };
}

function withRateDetail(item, quotes) {
  return item.code === 'FX_RATE_MISSING' ? { ...item, ...rateDetailOf(item, quotes) } : item;
}

/**
 * 纯函数：家庭汇总计算。
 * @param {Object} options
 * @param {Array} options.accounts [{ accountId, portfolioId, buckets }]：每个券商账户一项，portfolioId 为当前归属（可空）
 * @param {Array} options.portfolios [{ portfolioId, name, currency, archived? }]：要列出贡献的组合，顺序即输出顺序
 * @param {Object} options.rates { USD?, CAD?, HKD? }（缺失 = 无汇率）
 * @returns {Object} { totalCny, buckets, fxRates, portfolioContributions, missing }
 *   buckets[币种] = { amount, cnyValue, rate }：金额只含可估值的账户，全部缺项时 amount 为 null；缺汇率时 cnyValue / rate 为 null。
 *   不属于任何在列组合的账户合并为一项 { portfolioId: null, name: '未分配账户' }。
 */
function buildFamilySummary({ accounts = [], portfolios = [], rates = {} }) {
  const buckets = {}; // 各币种：{ amount, cnyValue, rate }
  const missing = []; // 未计入总额的（账户, 币种）
  let totalCny = null;
  const contributionOf = fields => ({ ...fields, marketValueByCurrency: {}, cnyValue: 0, accounts: [] });
  const contributions = new Map(portfolios.map(item => [String(item.portfolioId), contributionOf(item)]));
  const listed = key => {
    if (!contributions.has(key)) {
      contributions.set(key, contributionOf({ portfolioId: null, name: UNASSIGNED_NAME, currency: null }));
    }
    return contributions.get(key);
  };

  for (const { accountId, portfolioId, buckets: accountBuckets } of accounts) {
    const contribution = listed(contributions.has(String(portfolioId)) ? String(portfolioId) : 'unassigned');
    const byCurrency = contribution.marketValueByCurrency;
    // 逐户读数：每户一项，各币种折算后合计未舍入的可估值部分；任一币种缺价/缺汇率即「估值不完整」
    const reading = { accountId, valuedCny: 0, incomplete: false };
    contribution.accounts.push(reading);
    for (const [currency, amount] of Object.entries(accountBuckets || {})) {
      const rate = currency === 'CNY' ? 1 : rates[currency] ?? null;
      if (amount === null || rate === null) {
        reading.incomplete = true;
        contribution.cnyValue = null;
        missing.push({
          accountId, portfolioId: contribution.portfolioId, currency,
          code: amount === null ? 'VALUE_MISSING' : 'FX_RATE_MISSING'
        });
      } else {
        totalCny = (totalCny ?? 0) + amount * rate;
        reading.valuedCny += amount * rate;
        if (contribution.cnyValue !== null) contribution.cnyValue += amount * rate;
      }
      byCurrency[currency] = amount === null || byCurrency[currency] === null ? null : (byCurrency[currency] || 0) + amount;
      const bucket = buckets[currency] ??= { amount: null, rate };
      if (amount !== null) bucket.amount = (bucket.amount ?? 0) + amount;
    }
  }

  if (!missing.length) totalCny ??= 0;
  return {
    totalCny: money(totalCny),
    buckets: Object.fromEntries(Object.entries(buckets).map(([currency, { amount, rate }]) =>
      [currency, { amount: money(amount), cnyValue: money(amount === null || rate === null ? null : amount * rate), rate }])),
    fxRates: rates,
    portfolioContributions: [...contributions.values()].map(({ cnyValue, marketValueByCurrency, accounts: readings, ...fields }) => ({
      ...fields,
      accountCount: readings.length,
      // 账户行各自舍入到两位；incomplete 的账户 cnyValue 为 null（界面显示「—（估值不完整）」），可估值部分在 valuedCnyValue
      accounts: readings.map(({ accountId, valuedCny, incomplete }) => ({
        accountId, cnyValue: incomplete ? null : money(valuedCny), valuedCnyValue: money(valuedCny), incomplete
      })),
      marketValueByCurrency: Object.fromEntries(Object.entries(marketValueByCurrency).map(([currency, amount]) => [currency, money(amount)])),
      cnyValue: money(cnyValue),
      ratio: cnyValue === null || totalCny <= 0 ? null : money(cnyValue / totalCny * 100)
    })),
    missing
  };
}

/** 持仓估值所用的价格依据（估值依据面板用）：只取已算好的持仓字段，不重新取价。 */
const holdingBasis = ({ symbol, currency, quantity, latestPrice, priceDate, priceBasis, priceSource, priceStale, marketValue }) => ({
  symbol,
  currency: currency || 'UNKNOWN',
  quantity,
  price: latestPrice ?? null,
  priceDate: priceDate ?? null,
  priceBasis: priceBasis ?? null,
  priceSource: priceSource ?? null,
  priceStale: priceStale ?? null,
  marketValue: marketValue ?? null
});

/**
 * 各券商账户的资产分桶，每户一项，unvalued 为无法估值的标的及原因；一次读流水、一次取价（截至 now）。
 * incomplete：该户有无法估值的标的或现金缺金额；分桶按币种独立，缺价只让对应币种的桶为 null，
 * 其余币种的可估值部分照常保留（逐户概要与账户详情据此显示「估值不完整」并保留可估值金额）。
 */
async function valueAccounts(accounts, now = new Date()) {
  const ledgers = await readAccountLedgers(accounts.map(account => account._id));
  const symbols = symbolsOf([...ledgers.values()].flat());
  const latestPrices = symbols.length ? await marketData.getLatestPriceDetails(symbols, { now }) : {};
  return accounts.map(account => {
    const accountId = String(account._id);
    const { positions, issues, cash, buckets } = valueLedger(accountId, ledgers.get(accountId), latestPrices, { account });
    const broken = new Set(issues.map(issue => issue.symbol));
    return {
      accountId,
      incomplete: Object.values(buckets).some(amount => amount === null),
      portfolioId: account.portfolioId ? String(account.portfolioId) : null,
      buckets,
      cash,
      stalePrices: stalePricesOf(positions),
      // 逐持仓取价依据：与上面分桶同一次取价、同一批持仓；缺价时 price 为 null、priceDate 为 null
      holdings: positions.map(holdingBasis),
      unvalued: positions.filter(item => item.marketValue == null).map(({ symbol, currency }) => ({
        symbol, currency: currency || 'UNKNOWN', reason: broken.has(symbol) ? 'LEDGER_INVALID' : 'PRICE_MISSING'
      }))
    };
  });
}

/**
 * 单个券商账户的最新人民币市值（账户详情摘要用）。与家庭总览同一取价（截至 now）、同一取汇率（getLatestRateQuotes），
 * 口径只有 buildFamilySummary 这一份：把该账户当作唯一账户汇总，因此与家庭总览的账户行在同一输入下金额一致。
 * 估值不完整（缺价/缺汇率/现金缺金额）时 cnyValue 为 null，可估值部分在 valuedCnyValue，原币明细照常返回。
 * @returns {{accountId, asOf, cnyValue, valuedCnyValue, incomplete, byCurrency, missing, fxRateQuotes}}
 */
async function getAccountValuation(accountId, { now = new Date() } = {}) {
  const account = await requireAccount(accountId);
  const [[reading], fetchedQuotes] = await Promise.all([valueAccounts([account], now), fxRateService.getLatestRateQuotes(now)]);
  const used = Object.keys(reading.buckets);
  const quotes = fxRateService.completeLatestRateQuotes(fetchedQuotes, used, now);
  const rates = Object.fromEntries(Object.entries(quotes).map(([currency, quote]) => [currency, quote.rateToCny]));
  const summary = buildFamilySummary({ accounts: [reading], rates });
  const row = summary.portfolioContributions[0]?.accounts[0] ?? { cnyValue: 0, valuedCnyValue: 0, incomplete: false };
  const requiredDate = marketDate(now, householdTimeZone());
  const quoteOf = currency => (currency === 'CNY' ? cnyRateQuote(requiredDate) : quotes[currency]);
  return {
    accountId: String(account._id),
    asOf: now,
    cnyValue: row.cnyValue,
    valuedCnyValue: row.valuedCnyValue,
    incomplete: row.incomplete,
    // 各币种原币金额、折算汇率与折算值；缺项币种 amount 或 cnyValue 为 null，并暴露采用状态与参考报价
    byCurrency: used.map((currency) => {
      const quote = quoteOf(currency);
      const bucket = summary.buckets[currency];
      return {
        currency,
        ...bucket,
        rateDate: quote?.date ?? null,
        rateSource: quote?.source ?? null,
        rateStatus: quote?.rateStatus ?? (bucket.rate == null ? 'missing' : 'current'),
        requiredDate: quote?.requiredDate ?? null,
        referenceQuote: quote?.referenceQuote ?? null,
        rateDirection: quote?.rateDirection ?? 'toCny'
      };
    }),
    missing: summary.missing.map(item => ({
      currency: item.currency,
      code: item.code,
      ...(item.code === 'FX_RATE_MISSING' ? rateDetailOf(item, quotes) : {}),
      symbols: reading.unvalued.filter(({ currency }) => currency === item.currency).map(({ symbol, reason }) => ({ symbol, reason })),
      cashMissing: reading.cash.some(cash => cash.currency === item.currency && cash.balance === null)
    })),
    // 估值实际用到的各标的价格与报价日（同一次取价，缺价标的 price 为 null）
    holdings: reading.holdings,
    // 本次用到的各外币报价（含无记录时合成的 missing；人民币恒为 1 不列出）
    fxRateQuotes: Object.fromEntries(used
      .filter(currency => currency !== 'CNY' && quotes[currency])
      .map(currency => [currency, quotes[currency]]))
  };
}

/** 归档组合仅在仍有成员账户时列出，使各项贡献与总额对得上。accounts：带 portfolioId 的账户读数或账户文档。 */
function listedPortfolios(portfolios, accounts) {
  const occupied = new Set(accounts.map(item => String(item.portfolioId)));
  return portfolios
    .filter(item => !item.archived || occupied.has(String(item._id)))
    .map(item => ({ portfolioId: String(item._id), name: item.name, currency: item.currency, archived: Boolean(item.archived) }));
}

/** 按当前组合归属分组（与家庭总览同一规则）：每个账户只出现一次，不在列组合的账户并为「未分配账户」排在末尾。 */
function groupAccounts(portfolios, accounts) {
  const groups = listedPortfolios(portfolios, accounts).map(item => ({ ...item, accountIds: [] }));
  const byId = new Map(groups.map(group => [group.portfolioId, group]));
  const unassigned = { portfolioId: null, name: UNASSIGNED_NAME, currency: null, accountIds: [] };
  for (const { accountId, portfolioId } of accounts) {
    (byId.get(String(portfolioId)) || unassigned).accountIds.push(accountId);
  }
  return unassigned.accountIds.length ? [...groups, unassigned] : groups;
}

/**
 * 数据库编排：聚合家庭汇总 + 最近动态。
 * @param {Object} [options]
 * @param {Date} [options.now] 测试可注入
 */
async function computeFamilySummary({ now = new Date() } = {}) {
  const [portfolios, accounts] = await Promise.all([
    Portfolio.find({}).sort({ createdAt: -1 }).lean(),
    SourceAccount.find({}).sort({ _id: 1 }).lean()
  ]);
  const portfolioNames = new Map(portfolios.map(item => [String(item._id), item.name]));
  const accountById = new Map(accounts.map(item => [String(item._id), item]));

  const [accountValues, fetchedFxRateQuotes, recentTransactions, recentRebalanceRecords] = await Promise.all([
    valueAccounts(accounts, now),
    fxRateService.getLatestRateQuotes(now),
    Transaction.find(visibleQuery()).sort({ date: -1, _id: -1 }).limit(RECENT_LIMIT).lean(),
    RebalanceRecord.find().sort({ timestamp: -1, _id: -1 }).limit(RECENT_LIMIT).lean()
  ]);

  // 本次估值用到的币种：无任何 FxRate 记录的也合成 missing 说明（与账户详情同一口径）
  const usedCurrencies = accountValues.flatMap(({ buckets }) => Object.keys(buckets || {}));
  const fxRateQuotes = fxRateService.completeLatestRateQuotes(fetchedFxRateQuotes, usedCurrencies, now);
  const rates = Object.fromEntries(Object.entries(fxRateQuotes).map(([currency, quote]) => [currency, quote.rateToCny]));
  const summary = buildFamilySummary({
    accounts: accountValues,
    portfolios: listedPortfolios(portfolios, accounts),
    rates
  });
  const valuesByAccount = new Map(accountValues.map(item => [item.accountId, item]));

  return {
    asOf: now,
    ...summary,
    portfolioContributions: summary.portfolioContributions.map(group => ({
      ...group,
      accounts: group.accounts.map(row => {
        const account = accountById.get(row.accountId);
        return { ...row, broker: account?.broker ?? null, accountName: account ? displayName(account) : null };
      })
    })),
    // 各币种实际采用的汇率、实际报价日期与来源（与交易日历同一笔），供验收核对；人民币恒为 1 不列出
    fxRateQuotes,
    // 缺项附账户名，以及导致 VALUE_MISSING 的标的与原因、是否缺现金金额；缺汇率附所需报价日与参考报价
    missing: summary.missing.map(item => ({
      ...withRateDetail(item, fxRateQuotes),
      accountName: displayName(accountById.get(item.accountId)),
      symbols: valuesByAccount.get(item.accountId).unvalued
        .filter(({ currency }) => currency === item.currency)
        .map(({ symbol, reason }) => ({ symbol, reason })),
      cashMissing: valuesByAccount.get(item.accountId).cash.some(row => row.currency === item.currency && row.balance === null)
    })),
    // 按过期价格计入总额的（账户, 标的）：金额照算，总览标明
    stalePrices: accountValues.flatMap(({ accountId, stalePrices }) => stalePrices
      .map(row => ({ accountId, accountName: displayName(accountById.get(accountId)), ...row }))),
    // 现金为负的（账户, 币种）：照实计入总额，总览标明
    negativeCash: accountValues.flatMap(({ accountId, cash }) => cash
      .filter(row => row.balance !== null && row.balance < 0)
      .map(row => ({ accountId, accountName: displayName(accountById.get(accountId)), currency: row.currency, amount: row.balance }))),
    // 归属以账户当前所属组合为准，不看流水上的历史组合字段
    recentTransactions: recentTransactions.map(item => {
      const account = accountById.get(String(item.sourceAccountId));
      return {
        ...item,
        portfolioName: portfolioNames.get(String(account?.portfolioId)) || null,
        accountName: account ? displayName(account) : null
      };
    }),
    recentRebalanceRecords: (await withSuperseded(recentRebalanceRecords)).map(item => ({
      ...item,
      portfolioName: portfolioNames.get(String(item.portfolioId)) || '已删除组合'
    }))
  };
}

module.exports = { groupAccounts, computeFamilySummary, getAccountValuation, valueAccounts, buildFamilySummary, buildCurrencyBuckets, valueLedger };
