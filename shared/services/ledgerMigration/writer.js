// 迁移对业务集合的唯一写入口（TASK-123）。
// 每条写入都以「整份文档仍与刚读到的相同」为条件（$$ROOT 比对），期间被任何人改过就不会命中，绝不覆盖。
// 写入带 bypassDocumentValidation，以越过冻结期间的数据库级校验器（boundary.js）。

const { COLLECTIONS } = require('../accountAudit/snapshot');
const { digest } = require('../accountAudit/digest');
const { LedgerMigrationError } = require('./errors');

const BATCH = 200;

const unchanged = doc => ({ _id: doc._id, $expr: { $eq: ['$$ROOT', { $literal: doc }] } });

function updateOf(fields) {
  const $set = {};
  const $unset = {};
  for (const { path, value } of fields) {
    if (value === undefined) $unset[path] = '';
    else $set[path] = value;
  }
  return { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) };
}

/** write = { id, current, insert } | { id, current, fields: [{ path, value }] } | { id, current, remove: true } */
function operationOf({ current, insert, fields, remove }) {
  if (insert) return { insertOne: { document: insert } };
  if (remove) return { deleteOne: { filter: unchanged(current) } };
  return { updateOne: { filter: unchanged(current), update: updateOf(fields) } };
}

async function currentDocs(db, key, _ids) {
  const docs = await db.collection(COLLECTIONS[key]).find({ _id: { $in: _ids } }).toArray();
  return new Map(docs.map(doc => [String(doc._id), doc]));
}

/**
 * 按批写入一个集合。
 * @param {object} context { db, confirm, onWrite, batchSize }：confirm 在每批写入前确认仍独占迁移；
 *   onWrite(label) 在每批落库后调用（进度显示；验证脚本借此在任意一步终止进程）。
 */
async function writeAll({ db, confirm, onWrite = () => {}, batchSize = BATCH }, key, label, writes) {
  for (let start = 0; start < writes.length; start += batchSize) {
    const batch = writes.slice(start, start + batchSize);
    await confirm();
    let applied = 0;
    try {
      const result = await db.collection(COLLECTIONS[key]).bulkWrite(batch.map(operationOf), { ordered: true, bypassDocumentValidation: true });
      applied = result.insertedCount + result.matchedCount + result.deletedCount;
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
    if (applied !== batch.length) {
      throw new LedgerMigrationError(
        'CONCURRENT_CHANGE', `${label}：写入期间有记录被其他进程改动，已停止且没有覆盖它们；请确认旧进程已全部停止，再重跑同一命令`,
        [{ collection: COLLECTIONS[key], ids: batch.map(item => item.id) }]
      );
    }
    await onWrite(label);
  }
}

/** 迁移一步（plan.js 的 step）：已到位的跳过，仍是原样的写入，两者都不是即为外来改动，停止并指出记录。 */
async function applyStep(context, { name, collection, changes }) {
  const current = await currentDocs(context.db, collection, changes.map(change => change._id));
  const foreign = [];
  const writes = [];
  for (const change of changes) {
    const doc = current.get(change.id) ?? null;
    const hash = doc && digest(doc);
    if (change.after ? hash === digest(change.after) : !doc) continue;
    if (change.before ? hash !== digest(change.before) : doc) foreign.push(change.id);
    else if (change.op === 'insert') writes.push({ id: change.id, insert: change.after });
    else if (change.op === 'delete') writes.push({ id: change.id, current: doc, remove: true });
    else writes.push({ id: change.id, current: doc, fields: change.fields.map(({ path, after }) => ({ path, value: after })) });
  }
  if (foreign.length) {
    throw new LedgerMigrationError(
      'FOREIGN_CHANGE', `${name}：${foreign.length} 条记录既不是迁移前也不是迁移后的内容，说明冻结期间仍有写入；没有覆盖它们`,
      [{ collection: COLLECTIONS[collection], ids: foreign }]
    );
  }
  await writeAll(context, collection, name, writes);
  return writes.length;
}

module.exports = { applyStep, writeAll };
