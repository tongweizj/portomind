#!/usr/bin/env node
// 账本迁移命令行（#123）。业务逻辑在 shared/services/ledgerMigration；操作步骤见 docs/handbook/ops/LEDGER_MIGRATION.md。
// 不加载 .env、不读取 MONGO_URI：目标库必须由操作者显式给出。不带 --execute 时一律只读。
// 退出码：0 完成；2 有事项须先处理（差异、待确认、核对未通过、迁移后的新改动），没有越过它们；1 失败。

const fs = require('fs');
const { parseArgs } = require('util');
const migration = require('@portomind/shared/services/ledgerMigration');
const { databaseNameOf, openReadOnlyDatabase } = require('@portomind/shared/services/accountAudit/readOnlyDatabase');
const { prepareOutputDirectory } = require('@portomind/shared/services/accountAudit/output');
const { writeReport } = require('@portomind/shared/services/ledgerMigration/report');

const USAGE = `用法：node server/scripts/migrate-account-ledger.cjs [命令] --uri-file <文件> [选项]
  plan      （默认）只读预演         --mapping <account-mapping.json> --out <目录>
  status    只读，显示写入边界与迁移记录
  freeze    冻结写入                 --backup <备份标识> --execute
  apply     迁移并核对               --mapping <文件> --mapping-version <版本> --out <目录> --execute
  verify    只读重跑核对             --out <目录> [--valuation-at <ISO 时间>]
  release   核对通过后放行写入       --out <目录> --execute [--accept-missing]
  rollback  回退（缺 --execute 为预览） --out <目录> [--keep-newer] [--execute]
连接串须含库名；推荐 --uri-file，也可用 --uri。--out 为仓库外的空目录，产出含可识别数据。`;

const text = { type: 'string' };
const flag = { type: 'boolean' };
const OPTIONS = {
  uri: text, 'uri-file': text, mapping: text, 'mapping-version': text, out: text, backup: text, 'valuation-at': text,
  'keep-newer': flag, 'accept-missing': flag, execute: flag, help: flag
};
const REQUIRED = {
  plan: ['mapping', 'out'], status: [], freeze: ['backup', 'execute'], apply: ['mapping', 'mapping-version', 'out', 'execute'],
  verify: ['out'], release: ['out', 'execute'], rollback: ['out']
};
const NEEDS_ATTENTION = ['SNAPSHOT_DRIFT', 'MAPPING_BLOCKED', 'RECONCILE_FAILED', 'NEWER_CHANGES', 'WRITERS_ACTIVE', 'ROLLBACK_UNVERIFIED', 'FROZEN_DATA_MISSING'];

function readOptions(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  if (values.help) return null;
  const [command = 'plan', ...extra] = positionals;
  if (!Object.hasOwn(REQUIRED, command) || extra.length) throw new Error(`未知命令：${positionals.join(' ')}`);
  if (Boolean(values.uri) === Boolean(values['uri-file'])) throw new Error('须且只能给出 --uri 或 --uri-file 之一');
  const missing = REQUIRED[command].filter(name => !values[name]);
  if (missing.length) throw new Error(`${command} 缺少参数：${missing.map(name => `--${name}`).join('、')}`);
  const at = values['valuation-at'];
  if (at && (!/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/.test(at) || Number.isNaN(Date.parse(at)))) throw new Error('--valuation-at 须为带时区的 ISO 8601 时间');
  let mapping;
  if (values.mapping) {
    // 解析失败的原始报错会带出文件片段
    try { mapping = JSON.parse(fs.readFileSync(values.mapping, 'utf8')); } catch { throw new Error('--mapping 文件不存在或不是有效的 JSON'); }
  }
  return {
    command, mapping, mappingVersion: values['mapping-version'], backup: values.backup, keepNewer: Boolean(values['keep-newer']), acceptMissing: Boolean(values['accept-missing']), execute: Boolean(values.execute),
    valuationAt: at ? new Date(at) : undefined, out: values.out, uri: values.uri || fs.readFileSync(values['uri-file'], 'utf8').trim()
  };
}

async function readOnly(uri, work) {
  const target = await openReadOnlyDatabase(uri);
  try {
    const result = await work(target.db);
    target.finish();
    return result;
  } finally {
    await target.close();
  }
}

async function writable(uri, work) {
  const target = await migration.openMigrationDatabase(uri);
  try {
    return await work(target.db);
  } finally {
    await target.close();
  }
}

const COMMANDS = {
  plan: ({ uri, mapping }) => readOnly(uri, db => migration.previewMigration({ db, mapping })),
  status: ({ uri }) => readOnly(uri, db => migration.migrationStatus({ db })),
  freeze: ({ uri, backup }) => writable(uri, async (db) => {
    const { state, frozenAt } = await migration.freezeLedger({ db, backup });
    return { status: state, frozenAt };
  }),
  apply: ({ uri, mapping, mappingVersion, valuationAt }) => writable(uri, db => migration.applyMigration({
    db, mapping, mappingVersion, valuationAt, onWrite: label => console.log(`  已写入：${label}`)
  })),
  verify: ({ uri, valuationAt }) => readOnly(uri, async (db) => {
    const result = await migration.verifyMigration({ db, valuationAt });
    return { status: result.verification.ok ? 'verified' : 'failed', mapping: result.run.mapping, ...result };
  }),
  release: ({ uri, valuationAt, acceptMissing }) => writable(uri, db => migration.releaseLedger({ db, valuationAt, acceptMissing })),
  rollback: ({ uri, execute, keepNewer }) => (execute ? writable : readOnly)(uri, db => migration.rollbackMigration({ db, execute, keepNewer }))
};

function summarize(result) {
  const lines = [`结果：${result.status}`];
  if (result.mapping) lines.push(`映射版本 ${result.mapping.mappingVersion}`);
  if (result.run) lines.push(`迁移记录 ${result.run._id}（${result.run.state}）`);
  if (result.written !== undefined) lines.push(`写入业务记录 ${result.written} 条`);
  if (result.pending !== undefined) lines.push(`可撤销 ${result.pending} 条；迁移后的新改动 ${result.newer.length} 条`);
  for (const item of result.acceptedMissing || []) lines.push(`已接受缺失：${item.collection} ${item.ids.length} 条`);
  for (const item of result.steps || []) lines.push(`  ${item.name}：${item.count}`);
  for (const item of result.verification?.checks || []) lines.push(`  ${item.ok ? '通过' : '未通过'}  ${item.title}`);
  return lines.join('\n');
}

async function main() {
  const options = readOptions(process.argv.slice(2));
  if (!options) { console.log(USAGE); return 0; }
  databaseNameOf(options.uri);
  const directory = options.out ? prepareOutputDirectory(options.out) : null;
  const finish = (result) => {
    const mapping = result.mapping ?? result.run?.mapping ?? options.mapping;
    if (directory) console.log(`产出目录：${directory}（${writeReport(directory, { command: options.command, ...result, mapping }).join('、')}）`);
  };

  let result;
  try {
    result = await COMMANDS[options.command](options);
  } catch (error) {
    // 映射校验失败时没有可信的映射可供渲染
    if (directory && error.code && error.name === 'LedgerMigrationError' && error.code !== 'MAPPING_VERSION_MISMATCH') {
      finish({ status: 'failed', error, ...error.result, ...(error.code === 'SNAPSHOT_DRIFT' ? { drifts: error.details } : {}), ...(error.code === 'MAPPING_BLOCKED' ? { blockers: error.details } : {}) });
    }
    if (!NEEDS_ATTENTION.includes(error.code)) throw error;
    console.error(`没有完成 [${error.code}]：${error.message}`);
    if (error.code === 'WRITERS_ACTIVE') console.error(JSON.stringify(error.details[0], null, 2));
    return 2;
  }
  if (options.command === 'status') { console.log(JSON.stringify(result, null, 2)); return 0; }
  finish(result);
  console.log(summarize(result));
  return ['blocked', 'in_progress', 'failed'].includes(result.status) || result.newer?.length && result.status === 'preview' ? 2 : 0;
}

main().then(code => { process.exitCode = code; }, error => {
  // 驱动错误可能带上连接串片段：抹去凭据后再输出
  const message = String(error.message).replace(/\/\/[^/\s]*@/g, '//[REDACTED]@');
  console.error(`失败${error.code ? ` [${error.code}]` : ''}：${message}`);
  if (!error.code || String(error.code).startsWith('ERR_PARSE_ARGS')) console.error(USAGE);
  process.exitCode = 1;
});
