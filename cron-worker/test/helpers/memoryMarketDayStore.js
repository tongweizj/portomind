"use strict";
// 内存版市场日存储：与 shared/services/marketDayStatus.service 的 Mongo 存储同接口，
// 并复刻唯一键 (market, date) + 「只在缺失时写入」语义。

function createMemoryStore({ failOnInsertCall } = {}) {
  const rows = new Map();
  let insertCalls = 0;
  const key = (market, date) => `${market}|${date}`;
  return {
    rows,
    get insertCalls() { return insertCalls; },
    async findExistingDates(market, from, to) {
      const out = new Set();
      for (const row of rows.values()) {
        if (row.market === market && row.date >= from && row.date <= to) out.add(row.date);
      }
      return out;
    },
    async insertMissing(market, records) {
      insertCalls += 1;
      if (failOnInsertCall === insertCalls) throw new Error('simulated write failure');
      let inserted = 0;
      for (const record of records) {
        const k = key(market, record.date);
        if (!rows.has(k)) { rows.set(k, { market, ...record }); inserted += 1; }
      }
      return { inserted };
    },
    async latestDate(market, onOrBefore) {
      let latest = null;
      for (const row of rows.values()) {
        if (row.market === market && (!onOrBefore || row.date <= onOrBefore) && (!latest || row.date > latest)) latest = row.date;
      }
      return latest;
    },
    async listRange({ markets, from, to }) {
      return [...rows.values()]
        .filter(r => markets.includes(r.market) && r.date >= from && r.date <= to)
        .sort((a, b) => a.date.localeCompare(b.date) || a.market.localeCompare(b.market));
    },
    async upsertManual(record) { rows.set(key(record.market, record.date), { ...record }); return record; },
    seed(row) { rows.set(key(row.market, row.date), row); }
  };
}

module.exports = { createMemoryStore };
