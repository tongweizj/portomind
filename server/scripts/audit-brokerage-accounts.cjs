#!/usr/bin/env node
// 存量账户只读核验（#116）。业务逻辑在 shared/services/accountAudit；操作说明见 docs/handbook/ops/ACCOUNT_AUDIT.md。
// 不加载 .env、不读取 MONGO_URI：目标库必须由操作者显式给出。
// 退出码：0 无待处理事项；2 核验完成但仍有待确认 / 待收尾事项；1 失败，未产出映射。

const fs = require('fs');
const { parseArgs } = require('util');
const { runAccountAudit } = require('@portomind/shared/services/accountAudit');
const { mappingBlockers } = require('@portomind/shared/services/accountAudit/mappingSchema');
const { databaseNameOf, openReadOnlyDatabase } = require('@portomind/shared/services/accountAudit/readOnlyDatabase');
const { prepareOutputDirectory, writeOutputs } = require('@portomind/shared/services/accountAudit/output');

const USAGE = `用法：node server/scripts/audit-brokerage-accounts.cjs
  --uri-file <文件> | --uri <连接串>   已授权快照的连接串（须含库名；推荐 --uri-file，避免凭据进入命令历史）
  --out <目录>                        仓库外的空目录，产出含可识别数据
  --deployment <名称> --data-version <版本> --snapshot <快照标识> --snapshot-at <ISO 时间>
  [--decisions <文件>]                已填写的决议文件`;

const text = { type: 'string' };
const OPTIONS = {
  uri: text, 'uri-file': text, out: text, deployment: text, 'data-version': text, snapshot: text, 'snapshot-at': text, decisions: text, help: { type: 'boolean' }
};

// 解析失败的原始报错会带出文件片段，而决议文件含可识别数据
function readDecisions(file) {
  const content = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(content); } catch { throw new Error('--decisions 文件不是有效的 JSON'); }
}

function readOptions(argv) {
  const { values } = parseArgs({ args: argv, options: OPTIONS });
  if (values.help) return null;
  if (Boolean(values.uri) === Boolean(values['uri-file'])) throw new Error('须且只能给出 --uri 或 --uri-file 之一');
  const missing = ['out', 'deployment', 'data-version', 'snapshot', 'snapshot-at'].filter(name => !values[name]);
  if (missing.length) throw new Error(`缺少参数：${missing.map(name => `--${name}`).join('、')}`);
  const snapshotAt = new Date(values['snapshot-at']);
  if (!/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/.test(values['snapshot-at']) || Number.isNaN(snapshotAt.getTime())) {
    throw new Error('--snapshot-at 须为带时区的 ISO 8601 时间');
  }
  return {
    uri: values.uri || fs.readFileSync(values['uri-file'], 'utf8').trim(),
    out: values.out,
    decisions: values.decisions ? readDecisions(values.decisions) : null,
    source: { deployment: values.deployment, dataVersion: values['data-version'], snapshotLabel: values.snapshot, snapshotAt: snapshotAt.toISOString() }
  };
}

async function main() {
  const options = readOptions(process.argv.slice(2));
  if (!options) { console.log(USAGE); return 0; }
  databaseNameOf(options.uri);
  const directory = prepareOutputDirectory(options.out);

  const target = await openReadOnlyDatabase(options.uri);
  let result;
  let commands;
  try {
    result = await runAccountAudit({ db: target.db, source: options.source, decisions: options.decisions });
    commands = target.finish();
  } finally {
    await target.close();
  }
  writeOutputs(directory, result);

  const { mapping } = result;
  const blockers = mappingBlockers(mapping);
  console.log(`映射版本 ${mapping.mappingVersion}；已入账 ${mapping.coverage.committedCount} = 映射 ${mapping.coverage.mappedCount} + 例外 ${mapping.coverage.exceptionCount}，覆盖核对通过`);
  console.log(`发出的数据库命令（全部只读）：${Object.entries(commands).map(([name, times]) => `${name}×${times}`).join(' ')}`);
  console.log(`产出目录：${directory}`);
  if (blockers.length) console.log(`仍有 ${blockers.length} 项待处理：见 audit-report.md，在 decisions.template.json 的副本中填写决议后以 --decisions 重跑`);
  return blockers.length ? 2 : 0;
}

main().then(code => { process.exitCode = code; }, error => {
  // 驱动错误可能带上连接串片段：抹去凭据后再输出
  const message = String(error.message).replace(/\/\/[^/\s]*@/g, '//[REDACTED]@');
  console.error(`核验失败${error.code ? ` [${error.code}]` : ''}：${message}`);
  if (!error.code || String(error.code).startsWith('ERR_PARSE_ARGS')) console.error(USAGE);
  process.exitCode = 1;
});
