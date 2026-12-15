#!/usr/bin/env node
// FxRate 存量迁移命令行（#133）。业务逻辑在 shared/services/fxRateMigration.service。
// 不加载 .env：目标库必须由操作者显式给出（--uri 或环境变量 FX_MIGRATE_URI），连接串须含库名。
// 不带 --execute 只做盘点（索引、记录数、来源分布）；带 --execute 才换索引并补字段，可重复执行。
const { parseArgs } = require('util');
const mongoose = require('mongoose');
const FxRate = require('@portomind/shared/models/fxRate');
const { migrateFxRates } = require('@portomind/shared/services/fxRateMigration.service');

async function main() {
  const { values } = parseArgs({ options: { uri: { type: 'string' }, execute: { type: 'boolean' } } });
  const uri = values.uri || process.env.FX_MIGRATE_URI;
  if (!uri) throw new Error('用法：node server/scripts/migrate-fx-rates.cjs --uri <含库名的连接串> [--execute]');
  await mongoose.connect(uri, { autoIndex: false });
  try {
    if (!values.execute) {
      const docs = await FxRate.find().lean();
      const indexes = await FxRate.listIndexes().catch(() => []);
      console.log(JSON.stringify({ mode: 'inventory', count: docs.length, indexes: indexes.map(({ name, key, unique }) => ({ name, key, unique: Boolean(unique) })) }, null, 2));
      return;
    }
    console.log(JSON.stringify({ mode: 'execute', ...(await migrateFxRates()) }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => { console.error(error.message); process.exit(1); });
