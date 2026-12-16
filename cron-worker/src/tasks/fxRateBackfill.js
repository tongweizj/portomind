#!/usr/bin/env node
// 历史参考汇率回填 CLI（#131）。业务在 @portomind/shared/services/fxRateBackfill.service.js。
//   node cron-worker/src/tasks/fxRateBackfill.js [--from 1981-01-01] [--to YYYY-MM-DD] [--dry-run] [--json]
// 默认打印摘要；--json 输出完整缺口报告（含全部缺失日期与 Valet 查询区段）。
const minimist = require('minimist');

function formatReport(report) {
  const lines = [`汇率回填 ${report.range.from} ~ ${report.range.to}${report.dryRun ? '（dry-run 未写库）' : ''}`];
  for (const [currency, item] of Object.entries(report.currencies)) {
    const { count, ...reasons } = item.missing;
    const detail = Object.entries(reasons).map(([name, dates]) => `${name} ${dates.length}`).join(', ');
    lines.push(`${currency}: 首末报价日 ${item.firstQuoteDate || '-'} ~ ${item.lastQuoteDate || '-'} | 已有 ${item.existing}`
      + ` | 新增 h10 ${item.inserted.h10} / valet ${item.inserted.valet} | 缺工作日 ${count}${detail ? `（${detail}）` : ''}`);
  }
  lines.push(`Valet 查询区段 ${report.valetQueries.length}，失败 ${report.failures.length}`);
  for (const failure of report.failures) lines.push(`  失败 ${failure.source} ${failure.series || `${failure.from}~${failure.to}`}: ${failure.message}`);
  return lines.join('\n');
}

async function main() {
  require('../config/env');
  const mongoose = require('mongoose');
  mongoose.set('strictQuery', true);
  const { backfillFxHistory } = require('@portomind/shared/services/fxRateBackfill.service');
  const args = minimist(process.argv.slice(2), { string: ['from', 'to'], boolean: ['dry-run', 'json'] });
  for (const name of ['from', 'to']) {
    if (args[name] && !/^\d{4}-\d{2}-\d{2}$/.test(args[name])) throw new Error(`Invalid --${name}: ${args[name]}`);
  }
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const report = await backfillFxHistory({ from: args.from, to: args.to, dryRun: args['dry-run'] });
    console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report));
    if (report.failures.length) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
