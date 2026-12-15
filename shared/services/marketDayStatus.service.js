// shared/services/marketDayStatus.service.js
// 市场日状态的 Mongo 存储与按日期范围读取（供交易日历 #128 使用）。
// 存储接口（findExistingDates / insertMissing / latestDate / listRange）也是回填服务的注入点。

const MarketDayStatus = require('../models/marketDayStatus');

async function findExistingDates(market, from, to) {
  const rows = await MarketDayStatus.find({ market, date: { $gte: from, $lte: to } }).select('date').lean();
  return new Set(rows.map(row => row.date));
}

// 仅缺失时插入：upsert + $setOnInsert，已存在的键完全不改动；并发重复写入由唯一索引兜底。
async function insertMissing(market, records) {
  if (!records.length) return { inserted: 0 };
  await MarketDayStatus.init();
  const result = await MarketDayStatus.bulkWrite(records.map(record => ({
    updateOne: {
      filter: { market, date: record.date },
      update: { $setOnInsert: { market, ...record, createdAt: new Date() } },
      upsert: true
    }
  })), { ordered: false });
  return { inserted: result.upsertedCount || 0 };
}

// onOrBefore：只看不晚于该日期的记录（防止晚于「今天」的记录让补查区间错位）。
async function latestDate(market, onOrBefore) {
  const filter = onOrBefore ? { market, date: { $lte: onOrBefore } } : { market };
  const row = await MarketDayStatus.findOne(filter).sort({ date: -1 }).select('date').lean();
  return row ? row.date : null;
}

/**
 * 按日期范围读取。返回 [{ market, exchange, date, status, reason, source, sourceRef, sourceCoverage, manualOverride }]，
 * 按 date、market 升序；闭区间；不存在的日期不出现（调用方视为待核对）。
 */
async function listRange({ markets, from, to }) {
  const filter = { date: { $gte: from, $lte: to } };
  if (markets && markets.length) filter.market = { $in: markets };
  return MarketDayStatus.find(filter).sort({ date: 1, market: 1 }).lean();
}

// 人工修正：唯一允许覆盖既有记录的写入（含任何来源的已有记录）；整条替换并置 manualOverride。
// 之后回填 / 日常任务因「仅缺失时插入」不会再改动它。
async function upsertManual(record) {
  await MarketDayStatus.init();
  await MarketDayStatus.replaceOne(
    { market: record.market, date: record.date },
    { ...record, createdAt: new Date() },
    { upsert: true }
  );
  return record;
}

const mongoStore = { findExistingDates, insertMissing, latestDate, listRange, upsertManual };

module.exports = { mongoStore, findExistingDates, insertMissing, latestDate, listRange, upsertManual };
