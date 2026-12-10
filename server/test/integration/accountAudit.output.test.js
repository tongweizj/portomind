// #116：核验命令的产出与安全边界。接缝：runAccountAudit 的产出、输出目录守卫、命令行入口。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runAccountAudit } = require('@portomind/shared/services/accountAudit');
const { parseDecisions } = require('@portomind/shared/services/accountAudit/mappingSchema');
const { prepareOutputDirectory, writeOutputs } = require('@portomind/shared/services/accountAudit/output');
const { accountKeyHash } = require('@portomind/shared/services/brokerageAccount.service');
const { P, A, T, B, portfolio, account, tx, world, fakeDb } = require('../helpers/auditWorld');

const SCRIPT = path.resolve(__dirname, '../../scripts/audit-brokerage-accounts.cjs');
const REPO_ROOT = path.resolve(__dirname, '../../..');
const source = { deployment: 'synthetic', dataVersion: 'test', snapshotLabel: 'snap-1', snapshotAt: '2025-06-01T00:00:00.000Z' };

const sensitive = world({
  portfolios: [portfolio(1, { name: '机密组合甲' }), portfolio(2, { name: '机密组合乙' }), portfolio(3, { name: '机密空组合' })],
  sourceAccounts: [account(1, { alias: '机密别名', accountKeyHash: 'f'.repeat(64) })],
  importBatches: [{ _id: B(1), portfolioId: P(1), status: 'rolled_back', fileName: 'secret-statement.csv' }],
  transactions: [
    tx(1, 1, 1, { notes: '机密备注', source: { fileName: 'secret-statement.csv', externalId: 'SECRET-ORDER' } }),
    tx(2, 2, 1, { quantity: 98765 }),
    tx(3, 2, 1, { action: 'transfer_out', pairGroupId: 'secret-group' })
  ]
});
const audit = (data, decisions = null) => runAccountAudit({ db: fakeDb(data), source, decisions, now: new Date('2025-06-02T00:00:00Z') });

const tempDir = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('摘要报告只含汇总、代号与掩码标识，不含任何可识别原始数据', async () => {
  const flagged = {
    kind: 'portomind.account-mapping-decisions', schemaVersion: 1, confirmedBy: '机密姓名', confirmedAt: '2025-06-03T00:00:00.000Z',
    flags: [{ portfolioIds: [P(1)], sourceAccountIds: [], note: '机密标记' }], exceptions: [], findings: []
  };
  for (const { report } of [await audit(sensitive), await audit(sensitive, flagged)]) {
    for (const secret of ['机密', 'secret', 'SECRET', '98765', 'f'.repeat(16), P(1), A(1), T(1), B(1), 'SYN.TO']) {
      assert.equal(report.includes(secret), false, `报告泄露 ${secret}`);
    }
    for (const expected of ['synthetic', 'snap-1', '2025-06-01T00:00:00.000Z', '****9001', 'P-01', 'A-01', 'E-01', 'SHARED_SOURCE_ACCOUNT', 'INCOMPLETE_PAIR']) {
      assert.equal(report.includes(expected), true, `报告缺少 ${expected}`);
    }
  }
});

test('旧账户标识过短、末 4 位等于全文时，报告与产出都不显示它', async () => {
  const short = account(1, { accountKeyLast4: '7391', accountKeyHash: accountKeyHash('questrade', '7391') });
  const result = await audit(world({ portfolios: [portfolio(1)], sourceAccounts: [short], transactions: [tx(1, 1, 1)] }));
  assert.equal(JSON.stringify(result).includes('7391'), false);
});

test('报告记录缺失的集合为数据缺口', async () => {
  const { report } = await runAccountAudit({ db: fakeDb(world({ portfolios: [portfolio(1)] }), { absent: ['transferlegs'] }), source });
  assert.match(report, /transferlegs.*集合不存在/);
});

test('决议模板可直接填写：未填写时等于未决，填写后原样可用且不预填任何归属', async () => {
  const { decisionsTemplate } = await audit(sensitive);
  parseDecisions(decisionsTemplate);
  assert.deepEqual(decisionsTemplate.exceptions[0].accounts, []);
  assert.equal(decisionsTemplate.findings[0].action, null);

  const filled = structuredClone(decisionsTemplate);
  filled.confirmedBy = 'owner';
  filled.confirmedAt = '2025-06-03T00:00:00.000Z';
  const [exception] = filled.exceptions;
  exception.accounts = [{
    key: 'one', action: 'reuse', sourceAccountId: A(1), targetPortfolioId: P(1), scopes: exception.context.scopes.map(({ scopeId }) => ({ scopeId }))
  }];
  filled.findings[0].action = 'accept';
  const next = await audit(sensitive, filled);
  assert.equal(next.mapping.exceptions.length, 0);
  assert.equal(next.mapping.findings.find(item => item.code === 'INCOMPLETE_PAIR').status, 'confirmed');
  // 下一轮模板沿用已有决议，只需补充剩余事项
  assert.equal((await audit(sensitive, next.decisionsTemplate)).mapping.mappingVersion, next.mapping.mappingVersion);
});

test('例外证据逐笔列出涉及流水，供用户在受控环境核对', async () => {
  const { evidence, mapping } = await audit(sensitive);
  assert.equal(evidence.mappingVersion, mapping.mappingVersion);
  assert.deepEqual(evidence.exceptions[0].transactions.map(item => item.id), [T(1), T(2), T(3)]);
  assert.equal(evidence.exceptions[0].transactions[0].fileName, 'secret-statement.csv');
});

test('输出目录：拒绝仓库内、其他 git 工作区内及经符号链接指回仓库的路径', t => {
  const dir = tempDir(t);
  const otherRepo = path.join(dir, 'other');
  fs.mkdirSync(path.join(otherRepo, '.git'), { recursive: true });
  fs.symlinkSync(REPO_ROOT, path.join(dir, 'link'));
  for (const target of [REPO_ROOT, path.join(REPO_ROOT, 'tmp/new'), path.join(otherRepo, 'a/b'), path.join(dir, 'link/new')]) {
    assert.throws(() => prepareOutputDirectory(target), { code: 'UNSAFE_OUTPUT' }, target);
  }
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'tmp/new')), false);
});

test('产出文件仅当前用户可读，且不覆盖上一次核验', async t => {
  const target = path.join(tempDir(t), 'run-1');
  const files = writeOutputs(prepareOutputDirectory(target), await audit(sensitive));
  assert.deepEqual(files.map(file => path.basename(file)).sort(), ['account-mapping.json', 'audit-report.md', 'decisions.template.json', 'exception-evidence.json']);
  for (const file of files) assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.throws(() => prepareOutputDirectory(target), { code: 'UNSAFE_OUTPUT' });
});

const cli = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 20000 });
const labels = ['--deployment', 'x', '--data-version', 'v', '--snapshot', 's', '--snapshot-at', '2025-06-01T00:00:00Z'];

test('命令行：未显式给出连接串即拒绝，不读取环境变量中的默认库', t => {
  const result = cli(['--out', path.join(tempDir(t), 'o'), ...labels], { MONGO_URI: 'mongodb://127.0.0.1:1/never_used' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--uri/);
});

test('命令行：连接串缺库名或输出在仓库内时，在连接前拒绝；错误信息不含凭据', t => {
  const out = path.join(tempDir(t), 'o');
  const secret = 'mongodb://user:hunter2@127.0.0.1:1';
  const noDatabase = cli(['--uri', secret, '--out', out, ...labels]);
  const insideRepo = cli(['--uri', `${secret}/db`, '--out', path.join(REPO_ROOT, 'audit-out'), ...labels]);
  const unreachable = cli(['--uri', `${secret}/db?serverSelectionTimeoutMS=300`, '--out', out, ...labels]);
  assert.match(noDatabase.stderr, /库名/);
  assert.match(insideRepo.stderr, /仓库/);
  for (const result of [noDatabase, insideRepo, unreachable]) {
    assert.equal(result.status, 1);
    assert.equal(`${result.stdout}${result.stderr}`.includes('hunter2'), false);
  }
  assert.equal(fs.existsSync(path.join(out, 'account-mapping.json')), false);
});
