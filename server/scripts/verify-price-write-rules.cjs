#!/usr/bin/env node
// server/scripts/verify-price-write-rules.cjs
//
// #140：在**隔离临时库**验证价格写入规则的真实索引与并发行为。
// 只接受本机地址且库名含 verify 的连接串，结束时删除该库。
//
// 运行：PRICE_VERIFY_URI=mongodb://127.0.0.1:27999/price_verify node server/scripts/verify-price-write-rules.cjs

process.env.LOG_DIR ||= require('node:path').join(require('node:os').tmpdir(), 'portomind-price-verify-logs');

const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('strictQuery', true);

const Price = require('@portomind/shared/models/price');
const PriceDifference = require('@portomind/shared/models/priceDifference');
const storage = require('@portomind/shared/services/priceStorage.service');

const record = (price, day) => ({ symbol: 'VOO', market: 'US', currency: 'USD', price, timestamp: `${day}` });
const write = (price, day, source) => storage.writePrice(record(price, day), { source });

async function main() {
  const uri = process.env.PRICE_VERIFY_URI;
  if (!uri) throw new Error('PRICE_VERIFY_URI is required');
  const { hostname, pathname } = new URL(uri);
  if (!['127.0.0.1', 'localhost'].includes(hostname) || !pathname.includes('verify')) {
    throw new Error('拒绝执行：只接受本机且库名含 verify 的临时库');
  }
  await mongoose.connect(uri);
  try {
    await mongoose.connection.dropDatabase();
    await Promise.all([Price.syncIndexes(), PriceDifference.syncIndexes()]);

    for (let i = 1; i <= 20; i += 1) {
      const day = `2026-03-${String(i).padStart(2, '0')}`;
      await Promise.all([write(1, day, 'DAILY'), write(2, day, 'DAILY'), write(3, day, 'MANUAL')]);
      const rows = await Price.find({ symbol: 'VOO.US', timestamp: (await storage.findDayRows('VOO.US', day))[0].timestamp }).lean();
      assert.equal(rows.length, 1, `${day} 应只有一条`);
      assert.deepEqual([rows[0].price, rows[0].source], [3, 'MANUAL'], `${day} 手工价应胜出`);
    }
    assert.equal(await Price.countDocuments(), 20);

    await Price.create({ symbol: 'VOO.US', price: 9, timestamp: new Date('2026-04-01T04:00:00Z') });
    await Promise.all(Array.from({ length: 8 }, (_, i) => write(10 + i, '2026-04-01', 'HISTORY')));
    assert.equal((await Price.findOne({ price: 9 }).lean()).source, undefined, '来源不明旧值保留');
    assert.equal(await PriceDifference.countDocuments({ status: 'PENDING' }), 1, '每日一条待处理差异');

    console.log('PASS price write rules on isolated database');
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
