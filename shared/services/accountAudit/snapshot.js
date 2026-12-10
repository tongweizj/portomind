// 只读读取目标快照（#116）。
// 用独立的原生驱动连接、从不打开 Mongoose 默认连接：模型在连接后会自动建集合 / 建索引（写操作）。
// 只调用 listCollections / find / countDocuments；单机 MongoDB 没有快照会话，
// 一致性靠首尾两次读取的内容摘要相同来证明。

const { digest } = require('./digest');
const { AccountAuditError } = require('./errors');
const { VISIBLE_FILTER } = require('../transaction/visibility');

// 与 shared/models 的集合名一致（accountAudit.test.js 核对）
const COLLECTIONS = Object.freeze({
  portfolios: 'portfolios',
  sourceAccounts: 'sourceaccounts',
  transactions: 'transactions',
  importBatches: 'importbatches',
  transferLegs: 'transferlegs'
});
// 缺了它们就不是 PortoMind 业务库：库名写错时不能静默报告「0 笔」
const REQUIRED = Object.freeze(['portfolios', 'transactions']);

async function readOnce(db) {
  const present = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(item => item.name));
  const missing = REQUIRED.filter(key => !present.has(COLLECTIONS[key])).map(key => COLLECTIONS[key]);
  if (missing.length) {
    throw new AccountAuditError('TARGET_DATA_MISSING', `目标库缺少集合 ${missing.join('、')}：请核对快照与库名；存量核验保持待完成`);
  }
  const data = {};
  const collections = [];
  for (const [key, name] of Object.entries(COLLECTIONS)) {
    const docs = present.has(name) ? await db.collection(name).find({}).sort({ _id: 1 }).toArray() : [];
    data[key] = docs;
    collections.push({ name, present: present.has(name), count: docs.length, hash: digest(docs) });
  }
  return { data, collections, fingerprint: digest(collections) };
}

async function readSnapshot(db) {
  const first = await readOnce(db);
  const databaseCommittedCount = await db.collection(COLLECTIONS.transactions).countDocuments({ ...VISIBLE_FILTER });
  const second = await readOnce(db);
  if (first.fingerprint !== second.fingerprint) {
    const changed = first.collections.filter((item, index) => item.hash !== second.collections[index].hash).map(item => item.name);
    throw new AccountAuditError('SNAPSHOT_CHANGED', `核验期间数据发生变化（${changed.join('、')}）：请改用静止的快照副本后重跑`);
  }
  return { ...first, databaseCommittedCount };
}

module.exports = { COLLECTIONS, readSnapshot };
