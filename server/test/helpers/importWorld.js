// server/test/helpers/importWorld.js
//
// TASK-094：流水导入测试用的内存世界。替换 Transaction / Asset / Portfolio /
// SourceAccount / ImportBatch / TransferLeg / LedgerLock 中导入链路实际调用的静态方法，不连接 MongoDB。
// 查询匹配支持等值、点路径、$in、$nin、$ne、$exists、$lt、$gt；足够覆盖导入服务的查询形状。

const crypto = require('crypto');
const Transaction = require('@portomind/shared/models/transaction');
const Asset = require('@portomind/shared/models/asset');
const Price = require('@portomind/shared/models/price');
const Portfolio = require('@portomind/shared/models/portfolio');
const SourceAccount = require('@portomind/shared/models/sourceAccount');
const ImportBatch = require('@portomind/shared/models/importBatch');
const ImportSession = require('@portomind/shared/models/importSession');
const TransferLeg = require('@portomind/shared/models/transferLeg');
const BrokerSymbolMapping = require('@portomind/shared/models/brokerSymbolMapping');
const LedgerLock = require('@portomind/shared/models/ledgerLock');
const LedgerWriteBoundary = require('@portomind/shared/models/ledgerWriteBoundary');
const LedgerMigration = require('@portomind/shared/models/ledgerMigration');
const historyImport = require('@portomind/shared/services/historyImport.service');

let sequence = 0;
function nextId() {
  sequence += 1;
  return crypto.createHash('sha1').update(`import-world-${sequence}`).digest('hex').slice(0, 24);
}

/** 深拷贝；ObjectId 存为十六进制字符串（structuredClone 会丢掉其原型，无法再比较）。 */
function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (!value || typeof value !== 'object') return value;
  if (/^objectid$/i.test(value._bsontype)) return String(value);
  if (value instanceof Date) return new Date(value);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
}

function readPath(doc, path) {
  return path.split('.').reduce((value, key) => (value == null ? undefined : value[key]), doc);
}

function same(left, right) {
  if (left instanceof Date || right instanceof Date) return new Date(left).getTime() === new Date(right).getTime();
  return String(left) === String(right);
}

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([path, expected]) => {
    const actual = readPath(doc, path);
    // 与 MongoDB 一致：{ field: null } 同时匹配显式 null 与缺字段
    if (expected === null) return actual == null;
    // 与 MongoDB 一致：标量条件匹配包含它的数组字段
    if (Array.isArray(actual) && typeof expected !== 'object') return actual.some(item => same(item, expected));
    if (expected && typeof expected === 'object' && !(expected instanceof Date) &&
        Object.keys(expected).some(key => key.startsWith('$'))) {
      if ('$in' in expected && !expected.$in.some(item => actual !== undefined && same(actual, item))) return false;
      if ('$nin' in expected && actual !== undefined && expected.$nin.some(item => same(actual, item))) return false;
      if ('$ne' in expected && actual !== undefined && same(actual, expected.$ne)) return false;
      if ('$exists' in expected && (actual !== undefined) !== Boolean(expected.$exists)) return false;
      if ('$lt' in expected && !(new Date(actual) < new Date(expected.$lt))) return false;
      if ('$gt' in expected && !(new Date(actual) > new Date(expected.$gt))) return false;
      return true;
    }
    return actual !== undefined && same(actual, expected);
  });
}

function query(compute) {
  const chain = {
    select() { return chain; },
    sort() { return chain; },
    skip() { return chain; },
    limit() { return chain; },
    lean: async () => compute().map(doc => clone(doc)),
    then(resolve, reject) { return chain.lean().then(resolve, reject); }
  };
  return chain;
}

function single(compute) {
  const chain = {
    select() { return chain; },
    sort() { return chain; },
    lean: async () => { const doc = compute(); return doc ? clone(doc) : null; },
    then(resolve, reject) { return chain.lean().then(resolve, reject); }
  };
  return chain;
}

function applyUpdate(doc, update = {}) {
  const plain = Object.keys(update).some(key => !key.startsWith('$'));
  if (plain) Object.assign(doc, update);
  if (update.$set) {
    for (const [path, value] of Object.entries(update.$set)) {
      const keys = path.split('.');
      let target = doc;
      for (const key of keys.slice(0, -1)) target = target[key] ??= {};
      target[keys.at(-1)] = value;
    }
  }
  if (update.$unset) for (const key of Object.keys(update.$unset)) delete doc[key];
  if (update.$addToSet) {
    for (const [key, value] of Object.entries(update.$addToSet)) {
      doc[key] = doc[key] || [];
      if (!doc[key].some(item => same(item, value))) doc[key].push(value);
    }
  }
  doc.updatedAt = new Date(Date.now() + sequence++);
  return doc;
}

function duplicateKeyError() {
  const error = new Error('E11000 duplicate key error');
  error.code = 11000;
  return error;
}

/**
 * world = { portfolios, assets, transactions, sourceAccounts, importBatches, transferLegs, ledgerLocks }
 * hooks = { beforeFlip, beforeUpdate, beforeClaim, beforeLegFlip }
 *   beforeClaim(filter)：占用暂存对端（staged → consuming）之前；beforeLegFlip：暂存一端状态翻转之前：在 pending→committed 翻转 / 改写旧流水之前注入故障（模拟写入中断）。
 */
function installImportWorld(t, world = {}, hooks = {}) {
  const portfolios = world.portfolios || [];
  const assets = world.assets || [];
  const transactions = world.transactions || [];
  const sourceAccounts = world.sourceAccounts || [];
  const importBatches = world.importBatches || [];
  const transferLegs = world.transferLegs || [];
  const ledgerLocks = world.ledgerLocks || [];
  const ledgerMigrations = world.ledgerMigrations || [];
  const symbolMappings = world.symbolMappings || [];

  // #184：已核实券商代码映射（唯一键 broker + format + key + assetSymbol）
  t.mock.method(BrokerSymbolMapping, 'find', (filter) => query(() => symbolMappings.filter(doc => matches(doc, filter))));
  t.mock.method(BrokerSymbolMapping, 'updateOne', async (filter, update) => {
    let doc = symbolMappings.find(item => matches(item, filter));
    if (!doc) { doc = { _id: nextId(), ...filter }; symbolMappings.push(doc); }
    applyUpdate(doc, update);
    return { matchedCount: 1 };
  });
  t.mock.method(BrokerSymbolMapping, 'deleteOne', async (filter) => {
    const index = symbolMappings.findIndex(item => matches(item, filter));
    if (index >= 0) symbolMappings.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  });

  t.mock.method(Portfolio, 'exists', async (filter) => (portfolios.some(doc => matches(doc, filter)) ? { _id: filter._id } : null));
  t.mock.method(Portfolio, 'find', (filter) => query(() => portfolios.filter(doc => matches(doc, filter))));
  t.mock.method(Portfolio, 'findById', (id) => single(() => portfolios.find(doc => same(doc._id, id))));

  // 估值读最新价（marketData.getLatestPriceRecords）会直接 Asset.aggregate / Price.findOne；
  // 未接管时 Mongoose 在无连接下缓冲 10 秒才超时，每次触发都白等 10 秒（#203）。世界里没有行情，返回空。
  // 用例已自行接管行情（如家庭验收）时不覆盖
  const unmocked = method => !method.mock;
  if (unmocked(Asset.aggregate)) t.mock.method(Asset, 'aggregate', async (pipeline = []) => {
    const match = pipeline.find(stage => stage.$match)?.$match || {};
    return assets.filter(doc => matches(doc, match)).map(doc => ({ symbol: doc.symbol, market: doc.market }));
  });
  if (unmocked(Price.findOne)) t.mock.method(Price, 'findOne', () => single(() => null));
  t.mock.method(Asset, 'find', (filter) => query(() => assets.filter(doc => matches(doc, filter))));
  t.mock.method(Asset, 'findOne', (filter) => single(() => assets.find(doc => matches(doc, filter))));
  // #111：从导入预览经标的管理 API 添加标的（POST /api/assets）
  t.mock.method(Asset, 'exists', async (filter) => {
    const doc = assets.find(item => matches(item, filter));
    return doc ? { _id: doc._id } : null;
  });
  // 新建标的触发的历史导入（#143）需要 MongoDB，内存世界里不登记。
  t.mock.method(historyImport, 'settleHistoryImport', async () => null);
  t.mock.method(Asset, 'create', async (doc) => {
    if (assets.some(item => item.symbol === doc.symbol)) throw duplicateKeyError();
    const created = { _id: nextId(), active: true, watchlist: false, createdAt: new Date(), updatedAt: new Date(), ...clone(doc) };
    assets.push(created);
    return { ...created, toObject: () => ({ ...created }) };
  });

  t.mock.method(Transaction, 'find', (filter) => query(() => transactions.filter(doc => matches(doc, filter))));
  t.mock.method(Transaction, 'countDocuments', async (filter) => transactions.filter(doc => matches(doc, filter)).length);
  t.mock.method(Transaction, 'findById', (id) => single(() => transactions.find(doc => same(doc._id, id))));
  t.mock.method(Transaction, 'create', async (doc) => {
    const created = { _id: nextId(), createdAt: new Date(), updatedAt: new Date(), ...doc };
    transactions.push(created);
    return { ...created, toObject: () => ({ ...created }) };
  });
  t.mock.method(Transaction, 'insertMany', async (docs) => {
    const created = docs.map(doc => ({ _id: nextId(), createdAt: new Date(), updatedAt: new Date(), ...clone(doc) }));
    transactions.push(...created);
    return created;
  });
  t.mock.method(Transaction, 'updateMany', async (filter, update) => {
    if (hooks.beforeFlip && update?.$set?.status === 'committed') await hooks.beforeFlip();
    const matched = transactions.filter(doc => matches(doc, filter));
    matched.forEach(doc => applyUpdate(doc, update));
    return { matchedCount: matched.length, modifiedCount: matched.length };
  });
  t.mock.method(Transaction, 'updateOne', async (filter, update) => {
    if (hooks.beforeUpdate) await hooks.beforeUpdate(filter, update);
    const doc = transactions.find(item => matches(item, filter));
    if (doc) applyUpdate(doc, update);
    return { matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
  });
  t.mock.method(Transaction, 'findByIdAndUpdate', async (id, update) => {
    const doc = transactions.find(item => same(item._id, id));
    if (!doc) return null;
    applyUpdate(doc, update);
    return { ...clone(doc), toObject: () => clone(doc) };
  });
  t.mock.method(Transaction, 'findOneAndUpdate', (filter, update) => single(() => {
    const doc = transactions.find(item => matches(item, filter));
    return doc ? applyUpdate(doc, update) : null;
  }));
  t.mock.method(Transaction, 'findByIdAndDelete', async (id) => {
    const index = transactions.findIndex(doc => same(doc._id, id));
    if (index < 0) return null;
    const [doc] = transactions.splice(index, 1);
    return { ...clone(doc), toObject: () => clone(doc) };
  });
  t.mock.method(Transaction, 'deleteMany', async (filter) => {
    const keep = transactions.filter(doc => !matches(doc, filter));
    const deletedCount = transactions.length - keep.length;
    transactions.splice(0, transactions.length, ...keep);
    return { deletedCount };
  });

  t.mock.method(SourceAccount, 'find', (filter = {}) => query(() => sourceAccounts.filter(doc => matches(doc, filter))));
  t.mock.method(SourceAccount, 'findById', (id) => single(() => sourceAccounts.find(doc => same(doc._id, id))));
  t.mock.method(SourceAccount, 'findOne', (filter) => single(() => sourceAccounts.find(doc => matches(doc, filter))));
  // 模拟唯一索引 (broker, accountKeyHash)；真实索引由 scripts/verify-brokerage-account.cjs 验证
  const assertIdentityFree = (doc, selfId) => {
    if (doc.accountKeyHash && sourceAccounts.some(item => !same(item._id, selfId) &&
        item.broker === doc.broker && item.accountKeyHash === doc.accountKeyHash)) {
      throw duplicateKeyError();
    }
  };
  t.mock.method(SourceAccount, 'init', async () => SourceAccount);
  t.mock.method(SourceAccount, 'updateMany', async (filter, update) => {
    const matched = sourceAccounts.filter(doc => matches(doc, filter));
    matched.forEach(doc => applyUpdate(doc, update));
    return { matchedCount: matched.length, modifiedCount: matched.length };
  });
  t.mock.method(SourceAccount, 'create', async (doc) => {
    assertIdentityFree(doc);
    const created = { _id: nextId(), portfolioIds: [], createdAt: new Date(), updatedAt: new Date(), ...doc };
    sourceAccounts.push(created);
    return { ...created, toObject: () => ({ ...created }) };
  });
  t.mock.method(SourceAccount, 'findByIdAndUpdate', (id, update) => single(() => {
    const doc = sourceAccounts.find(item => same(item._id, id));
    return doc ? applyUpdate(doc, update) : null;
  }));
  t.mock.method(SourceAccount, 'findOneAndUpdate', (filter, update) => single(() => {
    const doc = sourceAccounts.find(item => matches(item, filter));
    if (!doc) return null;
    assertIdentityFree({ ...doc, ...update.$set }, doc._id);
    return applyUpdate(doc, update);
  }));
  t.mock.method(SourceAccount, 'deleteOne', async (filter) => {
    const index = sourceAccounts.findIndex(doc => matches(doc, filter));
    if (index >= 0) sourceAccounts.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  });
  t.mock.method(SourceAccount, 'updateOne', async (filter, update) => {
    const doc = sourceAccounts.find(item => matches(item, filter));
    if (doc) applyUpdate(doc, update);
    return { matchedCount: doc ? 1 : 0 };
  });

  const createBatch = async (doc) => {
    if (doc.lockKey && importBatches.some(item => item.status === 'committing' && item.lockKey === doc.lockKey)) {
      throw duplicateKeyError();
    }
    const created = { _id: nextId(), createdAt: new Date(), updatedAt: new Date(), ...clone(doc) };
    importBatches.push(created);
    return { ...created, toObject: () => ({ ...created }) };
  };
  // 与 Model.create 相同：传数组（可带写关注等选项）返回数组
  t.mock.method(ImportBatch, 'create', async (docs) => (Array.isArray(docs) ? Promise.all(docs.map(createBatch)) : createBatch(docs)));
  t.mock.method(ImportBatch, 'updateMany', async (filter, update) => {
    const matched = importBatches.filter(doc => matches(doc, filter));
    matched.forEach(doc => applyUpdate(doc, update));
    return { matchedCount: matched.length };
  });

  t.mock.method(TransferLeg, 'find', (filter = {}) => query(() => transferLegs.filter(doc => matches(doc, filter))));
  t.mock.method(TransferLeg, 'exists', async (filter) => {
    const doc = transferLegs.find(item => matches(item, filter));
    return doc ? { _id: doc._id } : null;
  });
  t.mock.method(TransferLeg, 'insertMany', async (docs) => {
    const created = docs.map(doc => ({ _id: nextId(), createdAt: new Date(), updatedAt: new Date(), ...clone(doc) }));
    transferLegs.push(...created);
    return created;
  });
  t.mock.method(TransferLeg, 'updateOne', async (filter, update) => {
    if (hooks.beforeClaim && update?.$set?.status === 'consuming') await hooks.beforeClaim(filter);
    const doc = transferLegs.find(item => matches(item, filter));
    if (doc) applyUpdate(doc, update);
    return { matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
  });
  t.mock.method(TransferLeg, 'updateMany', async (filter, update) => {
    if (hooks.beforeLegFlip && ['staged', 'committed'].includes(update?.$set?.status) && !update.$unset) await hooks.beforeLegFlip();
    const matched = transferLegs.filter(doc => matches(doc, filter));
    matched.forEach(doc => applyUpdate(doc, update));
    return { matchedCount: matched.length };
  });
  t.mock.method(TransferLeg, 'deleteMany', async (filter) => {
    const keep = transferLegs.filter(doc => !matches(doc, filter));
    const deletedCount = transferLegs.length - keep.length;
    transferLegs.splice(0, transferLegs.length, ...keep);
    return { deletedCount };
  });

  t.mock.method(ImportBatch, 'exists', async (filter) => {
    const doc = importBatches.find(item => matches(item, filter));
    return doc ? { _id: doc._id } : null;
  });
  t.mock.method(ImportBatch, 'find', (filter) => query(() => importBatches.filter(doc => matches(doc, filter))));
  t.mock.method(ImportBatch, 'updateOne', async (filter, update) => {
    const doc = importBatches.find(item => matches(item, filter));
    if (doc) applyUpdate(doc, update);
    return { matchedCount: doc ? 1 : 0 };
  });

  // TASK-183：可续办的导入批次
  const importSessions = world.importSessions || [];
  t.mock.method(ImportSession, 'create', async (docs) => {
    const created = docs.map(doc => ({ _id: nextId(), createdAt: new Date(), updatedAt: new Date(), leaseToken: null, leaseUntil: null, ...clone(doc) }));
    importSessions.push(...created);
    return created.map(doc => ({ ...doc, toObject: () => clone(doc) }));
  });
  t.mock.method(ImportSession, 'find', (filter) => query(() => importSessions.filter(doc => matches(doc, filter))));
  const updateSessions = async (filter, update) => {
    const matched = importSessions.filter(doc => matches(doc, filter));
    matched.forEach(doc => applyUpdate(doc, clone(update)));
    return { matchedCount: matched.length };
  };
  t.mock.method(ImportSession, 'updateOne', async (filter, update) => {
    const doc = importSessions.find(item => matches(item, filter));
    if (doc) { applyUpdate(doc, clone(update)); }
    return { matchedCount: doc ? 1 : 0 };
  });
  t.mock.method(ImportSession, 'updateMany', updateSessions);

  t.mock.method(LedgerMigration, 'find', (filter) => query(() => ledgerMigrations.filter(doc => matches(doc, filter))));

  // 账户账本锁：_id 唯一 + 条件更新接管（真实并发由 scripts/verify-account-ledger.cjs 验证）
  // 写入边界默认开放；冻结行为见 ledgerWriteBoundary.api.test.js
  t.mock.method(LedgerWriteBoundary, 'findById', () => single(() => null));
  t.mock.method(LedgerLock, 'create', async (doc) => {
    if (ledgerLocks.some(item => item._id === doc._id)) throw duplicateKeyError();
    ledgerLocks.push({ ...doc });
    return { ...doc };
  });
  t.mock.method(LedgerLock, 'findById', (id) => single(() => ledgerLocks.find(item => item._id === id)));
  t.mock.method(LedgerLock, 'exists', async (filter) => {
    const doc = ledgerLocks.find(item => matches(item, filter));
    return doc ? { _id: doc._id } : null;
  });
  const updateLocks = async (filter, update) => {
    const matched = ledgerLocks.filter(item => matches(item, filter));
    matched.forEach(doc => applyUpdate(doc, update));
    return { matchedCount: matched.length };
  };
  t.mock.method(LedgerLock, 'updateOne', updateLocks);
  t.mock.method(LedgerLock, 'updateMany', updateLocks);
  t.mock.method(LedgerLock, 'deleteMany', async (filter) => {
    const keep = ledgerLocks.filter(item => !matches(item, filter));
    ledgerLocks.splice(0, ledgerLocks.length, ...keep);
  });

  const unmockedCalls = guardUnmocked(t);

  return { portfolios, assets, transactions, sourceAccounts, importBatches, importSessions, transferLegs, ledgerLocks, ledgerMigrations, symbolMappings, unmockedCalls };
}

// #205：世界涉及的模型里，会访问数据库的静态方法一旦没被接管（也没被用例自行 mock），
// Mongoose 在无连接时会缓冲 10 秒才超时，错误还常被代码吞掉（#203）。这里兜底成立即抛错，
// 并记录调用：被吞掉的错误也会让用例在 t.after 里失败，漏接管不再静默。
const GUARDED_MODELS = {
  Transaction, Asset, Price, Portfolio, SourceAccount, ImportBatch, ImportSession,
  TransferLeg, BrokerSymbolMapping, LedgerLock, LedgerWriteBoundary, LedgerMigration
};
const DB_METHODS = [
  'find', 'findOne', 'findById', 'findOneAndUpdate', 'findByIdAndUpdate', 'findOneAndDelete', 'findByIdAndDelete', 'findOneAndReplace',
  'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'create', 'insertMany', 'bulkWrite',
  'countDocuments', 'estimatedDocumentCount', 'aggregate', 'exists', 'distinct'
];

function guardUnmocked(t) {
  const unmockedCalls = [];
  for (const [modelName, Model] of Object.entries(GUARDED_MODELS)) {
    for (const method of DB_METHODS) {
      if (typeof Model[method] !== 'function' || Model[method].mock) continue;
      t.mock.method(Model, method, () => {
        const label = `${modelName}.${method}`;
        unmockedCalls.push(label);
        throw new Error(`importWorld: ${label} 未接管：请在 installImportWorld 补替身，或在用例里显式 mock`);
      });
    }
  }
  t.after(() => {
    if (unmockedCalls.length) throw new Error(`importWorld: 用例触发了未接管的数据库方法（可能已被代码吞掉错误）：${[...new Set(unmockedCalls)].join(', ')}`);
  });
  return unmockedCalls;
}

module.exports = { installImportWorld, matches };
