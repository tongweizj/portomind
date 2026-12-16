#!/usr/bin/env node
// cron-worker/src/tasks/marketDayBackfill.js
//
// TASK-129：市场开休市状态历史回填的 CLI 薄壳（一次性，可分批、可中断重跑）。
// 业务在 @portomind/shared/services/marketCalendarBackfill.service.js；本文件只负责
// 加载 cron-worker/.env、解析参数、建立 Mongo 连接、打印报告。
//
//   node cron-worker/src/tasks/marketDayBackfill.js \
//     [--markets CN-SH,CN-SZ,HK,US,CA] [--from 1980-01-01] [--to YYYY-MM-DD] \
//     [--batch month|year] [--max-batches N] [--dry-run] [--json]
//
// 默认 1980-01-01 至各市场当地今天；只插入有可信依据的缺失日期，已有记录与人工修正不触碰。

const minimist = require('minimist');
const { CALENDAR_MARKETS } = require('@portomind/shared/config/marketCalendar');

function assertDate(name, value) {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  const ok = parsed && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  if (!ok) throw new Error(`Invalid --${name}: ${value}`);
}

function parseArgs(argv) {
  const args = minimist(argv, { string: ['from', 'to', 'markets', 'batch', 'max-batches'], boolean: ['dry-run', 'json', 'index'], default: { index: true } });
  if (args.from) assertDate('from', args.from);
  if (args.to) assertDate('to', args.to);
  const markets = args.markets ? String(args.markets).split(',').map(v => v.trim()).filter(Boolean) : undefined;
  for (const market of markets || []) {
    if (!CALENDAR_MARKETS[market]) throw new Error(`Unsupported market: ${market}`);
  }
  const batch = args.batch || 'month';
  if (!['month', 'year'].includes(batch)) throw new Error(`Invalid --batch: ${batch}`);
  const maxBatches = args['max-batches'] ? Number(args['max-batches']) : undefined;
  if (maxBatches !== undefined && (!Number.isInteger(maxBatches) || maxBatches < 1)) throw new Error('Invalid --max-batches');
  return { markets, from: args.from, to: args.to, batch, maxBatches, dryRun: Boolean(args['dry-run']), useIndex: args.index };
}

function rangesText(ranges) {
  return ranges.length ? ranges.map(([a, b]) => (a === b ? a : `${a}~${b}`)).join(', ') : '-';
}

function formatReport(report) {
  const lines = [];
  for (const part of Object.values(report.markets)) {
    const c = part.counts;
    lines.push(`[${part.market}/${part.exchange}] ${part.from} ~ ${part.to}`);
    lines.push(`  已有 ${c.existing} | 新增 ${c.inserted} | 缺少来源 ${c.missingSource} | 早于市场启用 ${c.preLaunch} | 失败 ${c.failed}`);
    lines.push(`  新增区间: ${rangesText(part.ranges.inserted)}`);
    lines.push(`  缺少来源 ${c.missingSource} 区间: ${rangesText(part.ranges.missingSource)}`);
    lines.push(`  早于市场启用 ${c.preLaunch} 区间: ${rangesText(part.ranges.preLaunch)}`);
    lines.push(`  失败 ${c.failed} 区间: ${rangesText(part.ranges.failed)}`);
    for (const failure of part.failures) lines.push(`    失败原因 ${failure.from}~${failure.to}: ${failure.message}`);
    const recent = part.recent100;
    lines.push(`  最近100天 ${recent.window.from}~${recent.window.to}: 有资料漏入库已补齐 ${recent.backfilled.length}, 无法核实 ${recent.unverifiable.length}`);
  }
  const t = report.totals;
  lines.push(`合计: 已有 ${t.existing} | 新增 ${t.inserted} | 缺少来源 ${t.missingSource} | 早于市场启用 ${t.preLaunch} | 失败 ${t.failed}${report.interrupted ? ' | 已按 --max-batches 中断' : ''}${report.options.dryRun ? ' | dry-run 未写库' : ''}`);
  return lines.join('\n');
}

// 取数失败的市场整体跳过：插入式写入无法事后改正，不能悄悄退回推算规则。
async function loadIndexData({ markets, from, to }) {
  const { fetchIndexDays } = require('@portomind/shared/fetchers/indexHistoryFetcher');
  const { DEFAULT_BACKFILL_FROM } = require('@portomind/shared/config/marketCalendar');
  const result = { indexData: {}, markets: [], indexFailures: [] };
  for (const market of markets || Object.keys(CALENDAR_MARKETS)) {
    try {
      // 起点前移 31 天，使区间开头的休市日也落在行情覆盖内。
      const start = new Date(Date.parse(from || DEFAULT_BACKFILL_FROM) - 31 * 86400000).toISOString().slice(0, 10);
      result.indexData[market] = await fetchIndexDays(market, { from: start, to: to || new Date().toISOString().slice(0, 10) });
      result.markets.push(market);
    } catch (error) {
      result.indexFailures.push({ market, message: error.message });
    }
  }
  return result;
}

async function runFromCommandLine() {
  require('../config/env');
  const mongoose = require('mongoose');
  mongoose.set('strictQuery', true);
  const { taskLogger } = require('@portomind/shared/config/logger');
  const { backfillMarketDays } = require('@portomind/shared/services/marketCalendarBackfill.service');
  const argv = process.argv.slice(2);
  const options = parseArgs(argv);
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const { indexData, markets, indexFailures } = options.useIndex
      ? await loadIndexData(options)
      : { indexData: undefined, markets: options.markets, indexFailures: [] };
    for (const failure of indexFailures) console.error(`指数行情获取失败，跳过 ${failure.market}: ${failure.message}`);
    if (indexFailures.length) process.exitCode = 1;
    if (markets && !markets.length) return;
    const report = await backfillMarketDays({ ...options, markets, indexData });
    console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
    if (report.totals.failed > 0) process.exitCode = 1;
  } catch (error) {
    taskLogger.error('MARKET_DAY_BACKFILL_COMMAND_FAILED', { message: error.message, stack: error.stack });
    throw error;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  runFromCommandLine().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, formatReport };
