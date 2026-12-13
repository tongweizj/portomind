// 迁移计划（TASK-123 / Spec #115 M2）：纯函数，由「原账本 + 确认后的映射」推出每条记录迁移后的样子。
// 同一输入总得到同一计划（新账户的 _id 由 createKey 推出），因此中断后可重新计算并从任意一步继续。
//
// 只改这些字段，其余一概不动（含 updatedAt）：
// - 流水：sourceAccountId；完整划转配对的 transfer.counterpartSourceAccountId 随对端账户更新；
// - 账户：portfolioId；合并同一实际账户时由目标账户承接其缺失的标识 / 名称 / 类型；
// - 待配对的暂存划转端：sourceAccountId。
// 组合、导入批次、已收尾的暂存端不改。流水的 portfolioId 保留为原组合，供追溯。

const crypto = require('crypto');
const mongoose = require('mongoose');
const { collectFacts, idOf } = require('../accountAudit/facts');
const { digest } = require('../accountAudit/digest');
const { displayName } = require('../brokerageAccount.service');

const { ObjectId } = mongoose.mongo;
const COUNTERPART = 'transfer.counterpartSourceAccountId';

const same = (left, right) => digest({ value: left }) === digest({ value: right });
const readPath = (doc, path) => path.split('.').reduce((value, key) => value?.[key], doc);

/** 写入（value 为 undefined 时删除）点路径字段，返回新文档。 */
function withField(doc, path, value) {
  const [key, ...rest] = path.split('.');
  const next = { ...doc };
  const inner = rest.length ? withField(doc[key] || {}, rest.join('.'), value) : value;
  if (inner === undefined) delete next[key];
  else next[key] = inner;
  return next;
}

/** 映射项 → 目标账户 _id。新建账户由 createKey 推出；与快照中已有账户撞号时按固定次序换下一个。 */
function targetAccountIds(mapping, sourceAccounts) {
  const existing = new Map(sourceAccounts.map(doc => [String(doc._id), doc._id]));
  return new Map(mapping.mappings.map(({ mappingId, target }) => {
    if (target.action === 'reuse') return [mappingId, existing.get(target.sourceAccountId)];
    for (let attempt = 0; ; attempt += 1) {
      const id = crypto.createHash('sha256').update(`${target.createKey}#${attempt}`).digest('hex').slice(0, 24);
      if (!existing.has(id)) return [mappingId, new ObjectId(id)];
    }
  }));
}

/** 临时名称「券商账户 4827」：由 _id 推出，与现有名称重复时顺延。 */
function temporaryNameOf(_id, taken) {
  let name = displayName({ _id });
  while (taken.has(name)) name = `券商账户 ${String((Number(name.slice(-4)) + 1) % 10000).padStart(4, '0')}`;
  taken.add(name);
  return name;
}

/** 目标账户缺什么、被合并的账户有什么：身份三项作为整体承接，不拼凑。 */
function absorbedFields(target, merged) {
  const fields = {};
  if (!target.accountKeyHash) {
    const donor = merged.find(doc => doc.accountKeyHash && (!target.broker || doc.broker === target.broker));
    if (donor) for (const key of ['broker', 'accountKeyHash', 'accountKeyLast4']) if (donor[key]) fields[key] = donor[key];
  }
  for (const key of ['alias', 'accountType']) {
    const donor = merged.find(doc => doc[key]);
    if (!target[key] && donor) fields[key] = donor[key];
  }
  return fields;
}

/**
 * @param {object} input
 * @param {object} input.mapping 已通过 parseAccountMapping 且无 blockers
 * @param {object} input.data 原账本五个集合的全部文档（键同 accountAudit/snapshot.COLLECTIONS）
 * @param {Date} input.createdAt 新建账户的建档时间
 * @returns {{ steps: Array<{ name, collection, changes }>, correspondence: object[], notices: string[] }}
 *   change = { collection, id, _id, op: 'insert'|'update'|'delete', before, after, fields: [{ path, before, after }] }
 */
function planMigration({ mapping, data, createdAt }) {
  const targets = targetAccountIds(mapping, data.sourceAccounts);
  const accounts = new Map(data.sourceAccounts.map(doc => [String(doc._id), doc]));
  const portfolios = new Map(data.portfolios.map(doc => [String(doc._id), doc]));
  const taken = new Set(data.sourceAccounts.map(displayName));
  const notices = [];

  const change = (collection, before, values) => {
    const fields = Object.entries(values)
      .map(([path, after]) => ({ path, before: readPath(before, path), after }))
      .filter(field => !same(field.before ?? null, field.after ?? null));
    const after = fields.reduce((doc, field) => withField(doc, field.path, field.after), before);
    return fields.length ? { collection, id: String(before._id), _id: before._id, op: 'update', before, after, fields } : null;
  };

  const inserts = [];
  const deletes = [];
  const accountUpdates = [];
  const accountOfTransaction = new Map();
  const mergedInto = new Map();
  for (const item of mapping.mappings) {
    const _id = targets.get(item.mappingId);
    const portfolioId = item.targetPortfolioId === null ? null : portfolios.get(item.targetPortfolioId)._id;
    for (const id of item.scopes.flatMap(scope => scope.transactionIds)) accountOfTransaction.set(id, { _id, mappingId: item.mappingId });
    if (item.target.action === 'create') {
      const doc = { _id, temporaryName: temporaryNameOf(_id, taken), portfolioId, portfolioIds: [], createdAt, updatedAt: createdAt };
      inserts.push({ collection: 'sourceAccounts', id: String(_id), _id, op: 'insert', before: null, after: doc, fields: [] });
      continue;
    }
    const target = accounts.get(String(_id));
    const merged = item.target.mergedSourceAccountIds.map(id => accounts.get(id));
    for (const doc of merged) {
      mergedInto.set(String(doc._id), _id);
      deletes.push({ collection: 'sourceAccounts', id: String(doc._id), _id: doc._id, op: 'delete', before: doc, after: null, fields: [] });
    }
    const absorbed = absorbedFields(target, merged);
    const key = absorbed.accountKeyHash || target.accountKeyHash;
    const others = merged.filter(doc => doc.accountKeyHash && doc.accountKeyHash !== key).length;
    if (others) notices.push(`${item.mappingId}：合并的 ${others} 个来源账户另有不同的账户标识，迁移后只保留目标账户的标识（原值在迁移前记录中）`);
    accountUpdates.push(change('sourceAccounts', target, { portfolioId, ...absorbed }));
  }

  const pairedWith = new Map();
  for (const { family, complete, legs } of collectFacts({ data, databaseCommittedCount: 0 }).pairs) {
    if (family !== 'transfer' || !complete) continue;
    pairedWith.set(String(legs[0]._id), String(legs[1]._id));
    pairedWith.set(String(legs[1]._id), String(legs[0]._id));
  }

  const transactionUpdates = data.transactions.map(tx => {
    const id = String(tx._id);
    const values = { sourceAccountId: accountOfTransaction.get(id)._id };
    if (tx.transfer) {
      const other = pairedWith.get(id);
      const current = idOf(tx.transfer.counterpartSourceAccountId);
      const counterpart = other ? accountOfTransaction.get(other)._id : mergedInto.get(current);
      if (counterpart) values[COUNTERPART] = counterpart;
    }
    return change('transactions', tx, values);
  });

  const legTargets = new Map(mapping.uncommitted
    .filter(item => item.kind === 'transfer_leg' && item.targetMappingId).map(item => [item.id, targets.get(item.targetMappingId)]));
  const legUpdates = data.transferLegs.filter(leg => legTargets.has(String(leg._id)))
    .map(leg => change('transferLegs', leg, { sourceAccountId: legTargets.get(String(leg._id)) }));

  const correspondence = data.transactions.map(tx => {
    const { _id, mappingId } = accountOfTransaction.get(String(tx._id));
    return {
      transactionId: String(tx._id),
      mappingId,
      originalPortfolioId: idOf(tx.portfolioId),
      originalSourceAccountId: idOf(tx.sourceAccountId),
      targetAccountId: String(_id)
    };
  });

  const step = (name, collection, changes) => ({ name, collection, changes: changes.filter(Boolean) });
  return {
    steps: [
      step('建立待补账户', 'sourceAccounts', inserts),
      step('流水归入账户', 'transactions', transactionUpdates),
      step('暂存划转端归入账户', 'transferLegs', legUpdates),
      // 先移除被合并的记录，再由目标账户承接标识，避免撞唯一索引
      step('移除已合并的账户记录', 'sourceAccounts', deletes),
      step('账户挂回组合', 'sourceAccounts', accountUpdates)
    ],
    correspondence,
    notices
  };
}

module.exports = { planMigration, targetAccountIds, readPath, withField, same, COUNTERPART };
