// 回退计划（TASK-123）：纯函数，比较「原账本、迁移后应有的样子、当前内容」三者。
// 原则：只撤销迁移改过、且之后没有再被改动的字段；重新开放后新增、修改、删除的内容一律保留并列出，绝不覆盖。
// 已撤销的字段会等于原值，因此中断后用同一计划重跑只处理剩余部分。

const { digest } = require('../accountAudit/digest');
const { COLLECTIONS } = require('../accountAudit/snapshot');
const { planMigration, readPath, withField, same } = require('./plan');
const { LedgerMigrationError } = require('./errors');

// 账户身份三项须整体保留或整体撤销
const IDENTITY = ['broker', 'accountKeyHash', 'accountKeyLast4'];
const byId = docs => new Map(docs.map(doc => [String(doc._id), doc]));
const fieldNames = (left, right) => [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(key => !same(left[key] ?? null, right[key] ?? null)).sort();

/** 迁移在每个集合上的改动，以记录 id 为键。 */
function changesById(plan) {
  const changes = Object.fromEntries(Object.keys(COLLECTIONS).map(key => [key, new Map()]));
  for (const step of plan.steps) for (const change of step.changes) changes[step.collection].set(change.id, change);
  return changes;
}

/**
 * @returns {{ newer: object[], writes: { sourceAccounts, transactions, transferLegs, restores }, expected: object }}
 *   newer：迁移之后的改动 [{ collection, id, kind: 'added'|'modified'|'removed', fields, doc }]；
 *   writes：要执行的撤销；expected：回退完成后五个集合应有的内容（供核对）。
 */
function planRollback({ run, baseline, current }) {
  const plan = planMigration({ mapping: run.mapping, data: baseline, createdAt: run.startedAt });
  const changes = changesById(plan);
  const newer = [];
  const writes = { sourceAccounts: [], transactions: [], transferLegs: [], restores: [] };
  const expected = {};

  for (const key of Object.keys(COLLECTIONS)) {
    const originals = byId(baseline[key]);
    const result = byId(current[key]);
    const report = (id, kind, doc, fields = []) => newer.push({ collection: COLLECTIONS[key], id, kind, fields, doc });

    for (const [id, doc] of byId(current[key])) {
      const original = originals.get(id);
      const change = changes[key].get(id);
      if (!original && change?.op !== 'insert') { report(id, 'added', doc); continue; }
      if (change?.op === 'delete') {
        if (digest(doc) !== digest(original)) report(id, 'modified', doc, fieldNames(original, doc));
        continue;
      }
      const migrated = change?.after ?? original;
      if (change?.op === 'insert') {
        if (digest(doc) !== digest(migrated)) report(id, 'modified', doc, fieldNames(migrated, doc));
        continue; // 是否移除取决于有没有别的记录引用它，见下
      }
      const revert = [];
      let comparable = doc;
      const edited = field => ![field.after, field.before].some(value => same(readPath(doc, field.path) ?? null, value ?? null));
      const identityEdited = (change?.fields || []).some(field => IDENTITY.includes(field.path) && edited(field));
      for (const field of change?.fields || []) {
        if (identityEdited && IDENTITY.includes(field.path)) continue;
        const value = readPath(doc, field.path);
        if (same(value ?? null, field.after ?? null)) revert.push({ path: field.path, value: field.before });
        else if (!same(value ?? null, field.before ?? null)) continue;
        // 已撤销或待撤销的字段都按「迁移后」看待，只留下迁移之外的差异
        comparable = withField(comparable, field.path, field.after);
      }
      if (digest(comparable) !== digest(migrated)) report(id, 'modified', doc, fieldNames(migrated, comparable));
      if (revert.length) {
        writes[key].push({ id, current: doc, fields: revert });
        result.set(id, revert.reduce((next, { path, value }) => withField(next, path, value), doc));
      }
    }

    for (const [id, original] of originals) {
      if (result.has(id)) continue;
      if (changes[key].get(id)?.op === 'delete') {
        writes.restores.push({ id, insert: original });
        result.set(id, original);
      } else report(id, 'removed', original);
    }
    for (const [id, change] of changes[key]) {
      // 放行之后用户删除了迁移新建的账户（其流水必然已先被删除，逐条列在 removed 中）；迁移未完成时缺失是正常的
      if (change.op === 'insert' && !result.has(id) && run.state === 'completed') report(id, 'removed', change.after);
    }
    expected[key] = result;
  }

  // 新建的账户：没有任何新改动、也没有记录仍引用它时才移除
  const edited = new Set(newer.map(item => item.id));
  const referenced = new Set([...expected.transactions.values(), ...expected.transferLegs.values(), ...expected.importBatches.values()]
    .map(doc => String(doc.sourceAccountId)));
  const removals = [];
  for (const [id, change] of changes.sourceAccounts) {
    const doc = expected.sourceAccounts.get(id);
    if (change.op !== 'insert' || !doc || edited.has(id) || referenced.has(id)) continue;
    removals.push({ id, current: doc, remove: true });
    expected.sourceAccounts.delete(id);
  }
  writes.removals = removals;

  const identities = new Map();
  for (const [id, doc] of expected.sourceAccounts) {
    if (!doc.accountKeyHash) continue;
    const key = `${doc.broker}|${doc.accountKeyHash}`;
    if (identities.has(key)) {
      throw new LedgerMigrationError(
        'ROLLBACK_IDENTITY_CONFLICT', '回退后会有两个账户使用相同的券商与账户标识：迁移后填写的标识与原记录相同；请先在界面改正其中一个再回退',
        [{ collection: 'sourceaccounts', ids: [identities.get(key), id] }]
      );
    }
    identities.set(key, id);
  }
  return { newer, writes, expected };
}

module.exports = { planRollback };
