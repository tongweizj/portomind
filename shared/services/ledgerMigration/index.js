// 账本迁移：预演、冻结、迁移、核对、放行、回退（TASK-123 / Spec #115 M2）。
//
//   freeze ──> apply（存档 → 写入 → 核对）──> release
//                 └──────────── rollback ────────┘（回退后同样用 release 放行）
//
// - 输入只有 #116 的映射；归属规则在映射里，本模块不做归属判断。
// - 写入类操作都须在冻结期间、独占执行（租约 ledger-migration）；被杀掉后重跑同一命令即从断点继续。
// - 由命令行 server/scripts/migrate-account-ledger.cjs 调用，操作步骤见 docs/handbook/ops/LEDGER_MIGRATION.md。
//   server 与 cron-worker 的常规代码不引用本目录。

const mongoose = require('mongoose');
const { parseAccountMapping, mappingBlockers } = require('../accountAudit/mappingSchema');
const { databaseNameOf } = require('../accountAudit/readOnlyDatabase');
const { readSnapshot, COLLECTIONS } = require('../accountAudit/snapshot');
const { digest } = require('../accountAudit/digest');
const { LedgerLease } = require('../transaction/ledgerLease');
const { closeBoundary, openBoundary, boundaryStatus, missingSinceSeal } = require('./boundary');
const { locateDrift, REVIEW } = require('./drift');
const { LedgerMigrationError } = require('./errors');
const { UNFINISHED, BASELINES, runsOf, setRun, startRun, recordBaseline, readBaseline } = require('./journal');
const { planMigration } = require('./plan');
const { reconcile } = require('./reconcile');
const { planRollback } = require('./rollbackPlan');
const { readValuation } = require('./valuation');
const { applyStep, writeAll } = require('./writer');

const EXCLUSIVE_KEY = 'ledger-migration';
// 上一次执行被强制终止时，其租约最长 60 秒后过期：多等一会儿，让「直接重跑」可用
const EXCLUSIVE_WAIT_MS = 75_000;

/** 连接操作者显式给出的库。不自动建集合 / 索引：那会在冻结与核对之外改动目标库。 */
async function openMigrationDatabase(uri) {
  databaseNameOf(uri);
  mongoose.set('autoCreate', false);
  mongoose.set('autoIndex', false);
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri, { appName: 'portomind-ledger-migration' });
  return { db: mongoose.connection.db, close: () => mongoose.disconnect() };
}

/** 独占执行 work(confirm)；同一时间只有一个迁移进程能写入。 */
async function exclusive(work, waitMs = EXCLUSIVE_WAIT_MS) {
  const lease = new LedgerLease({ kind: 'migration', waitMs });
  const mapped = async run => {
    try {
      return await run();
    } catch (error) {
      if (!['LEASE_BUSY', 'LEASE_LOST'].includes(error.code)) throw error;
      throw new LedgerMigrationError('MIGRATION_BUSY', '另一个迁移命令正在执行，或本进程已失去独占权；没有继续写入。请确认只有一个操作者，稍后重跑');
    }
  };
  try {
    await mapped(() => lease.add([EXCLUSIVE_KEY]));
    return await work(() => mapped(() => lease.confirm()));
  } finally {
    await lease.release();
  }
}

/** 校验映射可用于迁移；写入类操作还须由操作者写明映射版本（版本摘要含快照指纹，二者一并锁定）。 */
function acceptMapping(value, expectedVersion) {
  const mapping = parseAccountMapping(value);
  if (expectedVersion !== undefined && expectedVersion !== mapping.mappingVersion) {
    throw new LedgerMigrationError('MAPPING_VERSION_MISMATCH', `指定的映射版本与文件不符：文件为 ${mapping.mappingVersion}`);
  }
  return mapping;
}

function assertNoBlockers(mapping) {
  const blockers = mappingBlockers(mapping);
  if (blockers.length) throw new LedgerMigrationError('MAPPING_BLOCKED', `映射仍有 ${blockers.length} 项待处理，不能迁移：请按存量核验说明确认后重新生成映射`, blockers);
}

function assertNoDrift(mapping, snapshot) {
  const drifts = locateDrift(mapping, snapshot);
  if (drifts.length) throw new LedgerMigrationError('SNAPSHOT_DRIFT', `目标库与核验快照不同（${drifts.length} 处），没有写入任何业务数据。${REVIEW}`, drifts);
}

const planOf = (run, baseline) => planMigration({ mapping: run.mapping, data: baseline, createdAt: run.startedAt });
const stepCounts = plan => plan.steps.map(({ name, changes }) => ({ name, count: changes.length }));
const lastRun = async db => (await runsOf(db)).at(-1) ?? null;

async function requireClosed(db) {
  const status = await boundaryStatus(db);
  if (!status.closed) throw new LedgerMigrationError('LEDGER_OPEN', '账本没有处于完整的冻结状态：请先执行 freeze');
  return status;
}

async function reconcileRun(db, run, baseline, valuationAt) {
  const { data: actual } = await readSnapshot(db);
  const valuation = await readValuation(db, baseline.transactions, valuationAt ?? new Date(run.mapping.source.snapshotAt));
  return reconcile({ mapping: run.mapping, baseline, actual, valuation });
}

// ── 只读 ──

/** 只读预演。db 为只读句柄（accountAudit/readOnlyDatabase.js）。不因差异抛错，全部列出供核对。 */
async function previewMigration({ db, mapping: input, now = new Date() }) {
  const mapping = acceptMapping(input);
  const blockers = mappingBlockers(mapping);
  const previous = (await runsOf(db)).filter(run => run.mappingVersion === mapping.mappingVersion).at(-1);
  if (previous && ['applying', 'applied', 'completed', 'rolling_back'].includes(previous.state)) {
    return { status: previous.state === 'applied' || previous.state === 'completed' ? 'already_applied' : 'in_progress', mapping, run: previous, blockers, drifts: [] };
  }
  const snapshot = await readSnapshot(db);
  const drifts = locateDrift(mapping, snapshot);
  if (blockers.length || drifts.length) return { status: 'blocked', mapping, blockers, drifts };
  const plan = planMigration({ mapping, data: snapshot.data, createdAt: now });
  return { status: 'ready', mapping, blockers, drifts, steps: stepCounts(plan), correspondence: plan.correspondence, notices: plan.notices };
}

async function migrationStatus({ db }) {
  const { state, closed, backup, frozenAt, openedAt, unfenced } = await boundaryStatus(db);
  const runs = (await runsOf(db)).map(({ _id, state: runState, startedAt, appliedAt, completedAt, rolledBackAt }) => ({ id: _id, state: runState, startedAt, appliedAt, completedAt, rolledBackAt }));
  return { boundary: { state, closed, backup, frozenAt, openedAt, unfenced: state === 'open' ? [] : unfenced }, runs };
}

/** 迁移核对，可随时只读重跑。放行之后的正常新增与修改会显示为差异。 */
async function verifyMigration({ db, valuationAt }) {
  const run = await lastRun(db);
  if (!run || !['applying', 'applied', 'completed'].includes(run.state)) throw new LedgerMigrationError('NOTHING_TO_VERIFY', '没有可核对的迁移');
  const baseline = await readBaseline(db, run);
  return { run, verification: await reconcileRun(db, run, baseline, valuationAt), correspondence: planOf(run, baseline).correspondence };
}

// ── 写入（须为 openMigrationDatabase 打开的库） ──

async function freezeLedger({ db, backup, drainMs, waitMs }) {
  if (!backup) throw new LedgerMigrationError('BACKUP_REQUIRED', '冻结前须先完成备份，并写明备份标识');
  return exclusive(() => closeBoundary(db, { backup, drainMs }), waitMs);
}

/**
 * 执行迁移。已完成的同一映射直接返回，不写任何业务数据；中断过的从断点继续。
 * 核对不通过时抛 RECONCILE_FAILED，保持冻结，由操作者回退或排查后重跑。
 */
async function applyMigration({ db, mapping: input, mappingVersion, valuationAt, onWrite, batchSize, waitMs }) {
  if (!mappingVersion) throw new LedgerMigrationError('MAPPING_VERSION_REQUIRED', '执行迁移须写明已核对的映射版本');
  const mapping = acceptMapping(input, mappingVersion);
  assertNoBlockers(mapping);
  return exclusive(async confirm => {
    const runs = await runsOf(db);
    const previous = runs.filter(run => run.mappingVersion === mapping.mappingVersion);
    let run = previous.at(-1);
    if (run && ['applied', 'completed'].includes(run.state)) return { status: 'already_applied', run, written: 0 };
    const unfinished = runs.find(item => UNFINISHED.includes(item.state) && (item !== run || item.state === 'rolling_back'));
    if (unfinished) throw new LedgerMigrationError('MIGRATION_IN_PROGRESS', `迁移 ${unfinished._id} 尚未结束（${unfinished.state}）：请先完成、放行或回退它`);
    const boundary = await requireClosed(db);

    if (run?.state !== 'applying') {
      const snapshot = await readSnapshot(db);
      assertNoDrift(mapping, snapshot);
      await confirm();
      if (run?.state !== 'recording') run = await startRun(db, { mapping, boundary, previous, now: new Date() });
      await recordBaseline(db, run, snapshot.data);
      await onWrite?.('原账本存档');
      await readBaseline(db, run);
      await confirm();
      await setRun(db, run, { state: 'applying' });
    }
    const baseline = await readBaseline(db, run);
    const plan = planOf(run, baseline);
    // 迁移自己移除 / 新建的账户：放行时的缺失核对据此排除
    const accountsBy = op => plan.steps.flatMap(step => step.changes).filter(change => change.collection === 'sourceAccounts' && change.op === op).map(change => change.id);
    await setRun(db, run, { removedAccountIds: accountsBy('delete'), createdAccountIds: accountsBy('insert') });
    let written = 0;
    for (const step of plan.steps) written += await applyStep({ db, confirm, onWrite, batchSize }, step);

    const verification = await reconcileRun(db, run, baseline, valuationAt);
    const result = { run, written, steps: stepCounts(plan), correspondence: plan.correspondence, notices: plan.notices, verification };
    if (!verification.ok) {
      throw Object.assign(new LedgerMigrationError('RECONCILE_FAILED', '迁移已写入但核对未通过，账本保持冻结：请查看核对结果，回退或排查后重跑', verification.checks.filter(item => !item.ok)), { result });
    }
    await confirm();
    await setRun(db, run, { state: 'applied', appliedAt: new Date() });
    return { status: 'applied', ...result };
  }, waitMs);
}

/** 当前内容是否正是回退应得到的结果；返回不符之处。 */
async function rollbackProblems(db, run, expected) {
  const { data } = await readSnapshot(db);
  const problems = [];
  for (const [key, docs] of Object.entries(expected)) {
    const current = new Map(data[key].map(doc => [String(doc._id), digest(doc)]));
    const ids = [...new Set([...docs.keys(), ...current.keys()])].filter(id => !docs.has(id) || digest(docs.get(id)) !== current.get(id));
    if (ids.length) problems.push({ collection: COLLECTIONS[key], ids });
  }
  return problems;
}

/**
 * 撤销一次迁移。execute=false 时只读，返回将要撤销的数量与迁移后的新改动。
 * 有新改动时默认拒绝（NEWER_CHANGES）；keepNewer=true 才执行，并原样保留它们、存一份在迁移记录中。
 */
async function rollbackMigration({ db, execute = false, keepNewer = false, onWrite, batchSize, waitMs }) {
  const prepare = async () => {
    const run = await lastRun(db);
    if (!run || run.state === 'rolled_back') throw new LedgerMigrationError('NOTHING_TO_ROLL_BACK', '没有可回退的迁移');
    if (run.state === 'recording') return { run, newer: [], plan: null };
    const baseline = await readBaseline(db, run);
    const plan = planRollback({ run, baseline, current: (await readSnapshot(db)).data });
    // 已开始的回退沿用第一次认定的改动清单
    const stored = run.state === 'rolling_back'
      ? (await db.collection(BASELINES).find({ runId: run._id, collection: 'newer' }).sort({ _id: 1 }).toArray()).map(entry => entry.doc) : null;
    return { run, newer: stored ?? plan.newer, plan };
  };
  const countOf = plan => (plan ? Object.values(plan.writes).reduce((sum, list) => sum + list.length, 0) : 0);
  if (!execute) {
    const { run, newer, plan } = await prepare();
    return { status: 'preview', run, newer, pending: countOf(plan) };
  }

  return exclusive(async confirm => {
    await requireClosed(db);
    const { run, newer, plan } = await prepare();
    if (!plan) {
      await setRun(db, run, { state: 'rolled_back', rolledBackAt: new Date() });
      return { status: 'rolled_back', run, newer, written: 0 };
    }
    if (newer.length && !keepNewer && run.state !== 'rolling_back') {
      throw Object.assign(new LedgerMigrationError(
        'NEWER_CHANGES', `迁移之后有 ${newer.length} 处新增或改动，没有回退：请先查看清单，确认后加 --keep-newer 回退（这些内容会原样保留）`,
        newer.map(({ collection, id, kind, fields }) => ({ collection, id, kind, fields }))
      ), { result: { run, newer } });
    }
    if (run.state !== 'rolling_back') {
      await confirm();
      await db.collection(BASELINES).deleteMany({ runId: run._id, collection: 'newer' });
      if (newer.length) {
        await db.collection(BASELINES).insertMany(newer.map(item => ({ _id: `${run._id}|newer|${item.collection}|${item.id}`, runId: run._id, collection: 'newer', docId: item.id, doc: item })));
      }
      await setRun(db, run, { state: 'rolling_back' });
    }
    const context = { db, confirm, onWrite, batchSize };
    const { writes, expected } = plan;
    // 目标账户先交还承接来的标识，再恢复被合并的记录；新建账户最后移除
    await writeAll(context, 'sourceAccounts', '撤销账户归属', writes.sourceAccounts);
    await writeAll(context, 'sourceAccounts', '恢复被合并的账户记录', writes.restores);
    await writeAll(context, 'transactions', '撤销流水归属', writes.transactions);
    await writeAll(context, 'transferLegs', '撤销暂存划转端归属', writes.transferLegs);
    await writeAll(context, 'sourceAccounts', '移除新建账户', writes.removals);

    const problems = await rollbackProblems(db, run, expected);
    const drifts = newer.length ? [] : locateDrift(run.mapping, await readSnapshot(db));
    if (problems.length || drifts.length) {
      throw new LedgerMigrationError('ROLLBACK_UNVERIFIED', '回退后的内容与预期不符，账本保持冻结：请查看差异，或用备份恢复', [...problems, ...drifts]);
    }
    await confirm();
    await setRun(db, run, { state: 'rolled_back', rolledBackAt: new Date(), keptNewer: newer.length });
    return { status: 'rolled_back', run, newer, written: countOf(plan) };
  }, waitMs);
}

/** 冻结完成之后被删除的记录；迁移合并掉的账户、回退移除的新建账户不算。 */
async function deletedWhileFrozen(db, run) {
  const expected = new Set((run?.state === 'rolled_back' ? run.createdAccountIds : run?.removedAccountIds) || []);
  return (await missingSinceSeal(db))
    .map(({ collection, ids }) => ({ collection, ids: collection === COLLECTIONS.sourceAccounts ? ids.filter(id => !expected.has(id)) : ids }))
    .filter(item => item.ids.length);
}

/**
 * 放行写入。任何状态下都先核对冻结后没有记录被删除（拦截层挡不住删除）；操作者确认放弃这些记录时给 acceptMissing。
 * 迁移另须刚刚重新核对通过；回退须已验证。
 */
async function releaseLedger({ db, valuationAt, acceptMissing = false, waitMs }) {
  return exclusive(async confirm => {
    const run = await lastRun(db);
    if (run && ['recording', 'applying', 'rolling_back'].includes(run.state)) {
      throw new LedgerMigrationError('MIGRATION_IN_PROGRESS', `迁移 ${run._id} 停在 ${run.state}，不能放行：请重跑 apply 完成迁移，或执行 rollback`);
    }
    let verification = null;
    if (run?.state === 'applied') {
      await requireClosed(db);
      verification = await reconcileRun(db, run, await readBaseline(db, run), valuationAt);
      if (!verification.ok) {
        throw Object.assign(new LedgerMigrationError('RECONCILE_FAILED', '核对未通过，账本保持冻结', verification.checks.filter(item => !item.ok)), { result: { run, verification } });
      }
    }
    const missing = await deletedWhileFrozen(db, run);
    if (missing.length && !acceptMissing) {
      throw Object.assign(new LedgerMigrationError(
        'FROZEN_DATA_MISSING', '冻结之后有记录被删除，账本保持冻结：请确认旧进程已全部停止，按清单从备份或迁移前存档补回；确认放弃这些记录时加 --accept-missing', missing
      ), { result: { run, verification } });
    }
    if (run?.state === 'applied') {
      await confirm();
      await setRun(db, run, { state: 'completed', completedAt: new Date() });
    }
    await confirm();
    await openBoundary(db);
    return { status: 'open', run, verification, acceptedMissing: missing };
  }, waitMs);
}

module.exports = {
  openMigrationDatabase, previewMigration, migrationStatus, verifyMigration, freezeLedger, applyMigration, rollbackMigration, releaseLedger
};
