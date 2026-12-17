// #142 全历史覆盖结果：与抓取进度分开，任何时候都可按库内现状重新计算。
// 缺口分类依据历史开休市记录（#129），无记录按已复核规则，仍无依据的一律「待核对」。
// 行情源无数据不参与开休市判定，本身不证明休市或停牌。本服务只读，不改价格与估值快照。
const PriceDifference = require('../models/priceDifference');
const { taskLogger } = require('../config/logger');
const { resolveMarketDays } = require('./marketCalendar.service');
const { marketTimezone, isMarketOpenOn } = require('./marketDay.service');
const {
  countAssetCoverage, storedBucketDates, boundedMissingRanges
} = require('./priceCoverage.service');
const { marketDate } = require('../utils/marketTime');
const { toStorageSymbol } = require('../utils/symbol');

const nextDay = day => new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

/**
 * [from, to] 的历史交易日历：
 *   expected  应到价日 = 确认开市 + 资料不足但静态规则认为开市
 *   confirmed 其中有依据确认开市的日期
 *   closed    确认休市的日期，按原因分组
 */
async function historyCalendar(market, from, to) {
  let days;
  try {
    days = await resolveMarketDays(market, from, to);
  } catch (error) {
    // 日历读取失败不阻断价格入口：只按仓库内规则判定。
    taskLogger.warn('HISTORY_CALENDAR_UNAVAILABLE', { market, message: error.message });
    days = await resolveMarketDays(market, from, to, { store: { listRange: async () => [] } });
  }
  const expected = [];
  const confirmed = new Set();
  const closed = {};
  for (const { date, status, reason } of days) {
    if (status === 'CLOSED') (closed[reason] ||= []).push(date);
    else if (status === 'OPEN') {
      expected.push(date);
      confirmed.add(date);
    } else if (isMarketOpenOn(market, date)) expected.push(date);
  }
  return { expected, confirmed, closed };
}

const summarize = dates => ({ count: dates.length, ...boundedMissingRanges(dates, 4) });

/**
 * { asset, from, to, startVerified, failedRanges } → 覆盖结果。
 * 起点未验证时，缺口只从实际首个有价日起算。
 */
async function evaluateHistoryCoverage({ asset, from, to, startVerified, failedRanges = [], now = new Date() }) {
  const symbol = toStorageSymbol(asset.symbol, asset.market);
  const [stored, differences] = await Promise.all([
    storedBucketDates(symbol, from, to),
    PriceDifference.find({ symbol, status: 'PENDING' }).select('businessDay').lean()
  ]);
  const days = stored.sort();
  const actualFrom = days[0] ?? null;
  const actualTo = days[days.length - 1] ?? null;
  const gapFrom = startVerified ? from : actualFrom;

  const calendar = gapFrom ? await historyCalendar(asset.market, gapFrom, to) : null;
  const counted = calendar
    ? await countAssetCoverage(asset, gapFrom, to, { expectedTradingDates: () => calendar.expected })
    : null;
  const pendingDays = new Set(differences.map(item => item.businessDay));
  const gaps = { PENDING_REVIEW: [], FETCH_FAILED: [], CALENDAR_UNVERIFIED: [], UPSTREAM_GAP: [] };
  for (const day of counted?.missingDates || []) {
    if (pendingDays.has(day)) gaps.PENDING_REVIEW.push(day);
    else if (failedRanges.some(r => day >= r.from && day <= r.to)) gaps.FETCH_FAILED.push(day);
    else if (!calendar.confirmed.has(day)) gaps.CALENDAR_UNVERIFIED.push(day);
    else gaps.UPSTREAM_GAP.push(day);
  }

  const today = marketDate(now, marketTimezone(asset.market));
  const pendingPublication = to < today ? (await historyCalendar(asset.market, nextDay(to), today)).expected : [];
  const closed = Object.entries(calendar?.closed || {});

  return {
    from,
    to,
    startVerified,
    actualFrom,
    actualTo,
    expectedCount: counted?.expectedCount ?? null,
    matchedCount: counted?.actualCount ?? null,
    pendingDifferenceCount: differences.length,
    knownClosedDays: closed.reduce((total, [, dates]) => total + dates.length, 0),
    closed: Object.fromEntries(closed.map(([reason, dates]) => [reason, summarize(dates)])),
    pendingPublication: summarize(pendingPublication),
    gaps: Object.fromEntries(Object.entries(gaps).map(([key, list]) => [key, summarize(list)])),
    evaluatedAt: now
  };
}

module.exports = { evaluateHistoryCoverage, historyCalendar };
