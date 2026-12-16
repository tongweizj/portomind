#!/usr/bin/env node
// server/scripts/verify-price-basis.cjs
//
// #140：用公开样例代码实网核对各行情源历史与日常接口的价格、币种、当地日期。
// 只访问行情源，不连数据库。输出供人工对照交易所/基金公司公布值。

process.env.LOG_DIR ||= require('node:path').join(require('node:os').tmpdir(), 'portomind-price-verify-logs');

const { fetchLatest, fetchHistory } = require('@portomind/shared/services/priceFetch.service');

const SAMPLES = [
  { symbol: 'AAPL', market: 'US', note: '2020-08-31 4:1 拆股，拆股前应为约 500 USD', from: '2020-08-27', to: '2020-09-02' },
  { symbol: 'XIU', market: 'CA' },
  { symbol: '0700', market: 'HK' },
  { symbol: '600519', market: 'CN-SH', note: '高分红：复权价与实际收盘价差异明显', from: '2024-01-02', to: '2024-01-05' },
  { symbol: '000001', market: 'CN-SZ', from: '2024-01-02', to: '2024-01-05' },
  { symbol: '000001', market: 'CN-FUND', note: '应为单位净值而非累计净值', from: '2024-01-02', to: '2024-01-05' }
];

const show = record => `${record.timestamp.toISOString()} ${record.price} ${record.currency}`;

async function main() {
  const recent = new Date(Date.now() - 10 * 86400000);
  for (const sample of SAMPLES) {
    console.log(`\n== ${sample.market} ${sample.symbol} ${sample.note || ''}`);
    try {
      console.log(`latest   ${show(await fetchLatest(sample))}`);
      const ranges = [[recent, new Date()]];
      if (sample.from) ranges.unshift([new Date(`${sample.from}T00:00:00Z`), new Date(`${sample.to}T23:59:59Z`)]);
      for (const [from, to] of ranges) {
        for (const record of await fetchHistory(sample, from, to)) console.log(`history  ${show(record)}`);
      }
    } catch (error) {
      process.exitCode = 1;
      console.log(`UNVERIFIED ${error.category || 'INTERNAL'} ${error.message}`);
    }
  }
}

main();
