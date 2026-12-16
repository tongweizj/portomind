#!/usr/bin/env node
// server/scripts/inventory-prices.cjs
//
// #140：只读盘点价格存量（同日多条、旧时间戳桶、休市日记录、来源不明、旧代码写法）。
// 只执行 find，不建索引、不建集合。连接串须显式给出，不读取任何 .env。
//
// 运行：PRICE_INVENTORY_URI=mongodb://... node server/scripts/inventory-prices.cjs > report.json

const mongoose = require('mongoose');
mongoose.set('strictQuery', true);
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

const Price = require('@portomind/shared/models/price');
const Asset = require('@portomind/shared/models/asset');
const { analyzePrices } = require('@portomind/shared/services/priceInventory.service');

async function main() {
  const uri = process.env.PRICE_INVENTORY_URI;
  if (!uri) throw new Error('PRICE_INVENTORY_URI is required');
  await mongoose.connect(uri);
  try {
    const [rows, assets] = await Promise.all([
      Price.find({}).lean(),
      Asset.find({}, { symbol: 1, market: 1 }).lean()
    ]);
    process.stdout.write(`${JSON.stringify(analyzePrices(rows, assets), null, 2)}\n`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
