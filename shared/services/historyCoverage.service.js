// #142 全历史覆盖结果：与抓取进度分开，任何时候都可按库内现状重新计算。
// 缺口分类依据静态交易日历；已复核年份之外一律「待核对」。无数据响应本身不证明休市或停牌。
const PriceDifference = require('../models/priceDifference');
const { RULE_COVERAGE } = require('../config/marketCalendar');
const { normalizeMarket } = require('./calendar.service');
const { marketTimezone, isMarketOpenOn } = require('./marketDay.service');
const {
  countAssetCoverage, storedBucketDates, expectedTradingDates, boundedMissingRanges
} = require('./priceCoverage.service');
const { marketDate } = require('../utils/marketTime');
const { toStorageSymbol } = require('../utils/symbol');

const nextDay = day => new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

function calendarReviewed(market, day) {
  return (RULE_COVERAGE[normalizeMarket(market)] || []).some(r => r.reviewed && day >= r.from && day <= r.to);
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

  const counted = gapFrom ? await countAssetCoverage(asset, gapFrom, to) : null;
  const pendingDays = new Set(differences.map(item => item.businessDay));
  const gaps = { PENDING_REVIEW: [], FETCH_FAILED: [], CALENDAR_UNVERIFIED: [], UPSTREAM_GAP: [] };
  for (const day of counted?.missingDates || []) {
    if (pendingDays.has(day)) gaps.PENDING_REVIEW.push(day);
    else if (failedRanges.some(r => day >= r.from && day <= r.to)) gaps.FETCH_FAILED.push(day);
    else if (!calendarReviewed(asset.market, day)) gaps.CALENDAR_UNVERIFIED.push(day);
    else gaps.UPSTREAM_GAP.push(day);
  }

  let knownClosedDays = 0;
  if (counted) {
    const expected = new Set(counted.expectedDates);
    for (let day = gapFrom; day <= to; day = nextDay(day)) {
      if (!expected.has(day) && calendarReviewed(asset.market, day)) knownClosedDays += 1;
    }
  }

  const today = marketDate(now, marketTimezone(asset.market));
  const pendingPublication = to < today
    ? expectedTradingDates(asset.market, nextDay(to), today).filter(day => isMarketOpenOn(asset.market, day))
    : [];

  return {
    from,
    to,
    startVerified,
    actualFrom,
    actualTo,
    expectedCount: counted?.expectedCount ?? null,
    matchedCount: counted?.actualCount ?? null,
    pendingDifferenceCount: differences.length,
    knownClosedDays,
    pendingPublication: summarize(pendingPublication),
    gaps: Object.fromEntries(Object.entries(gaps).map(([key, list]) => [key, summarize(list)])),
    evaluatedAt: now
  };
}

module.exports = { evaluateHistoryCoverage };
