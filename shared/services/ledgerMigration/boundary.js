// 写入边界的操作侧（TASK-123）：冻结与放行。应用侧闸门见 models/ledgerWriteGuard.js。
//
// 冻结分两层：
// 1. 边界文档 ledgerwriteboundaries{_id:'ledger'}：新版 server / cron-worker 写库前读取，返回明确的 423；
// 2. 各受保护集合的数据库级校验器：任何不带 bypassDocumentValidation 的新增与修改都由 MongoDB 拒绝，
//    挡住不认识第 1 层的进程（旧版本、临时脚本）与检查之后才到达的写入。校验器拦不住删除：
//    旧版进程必须停掉，万一有删除，迁移核对会因流水缺失而失败。
// 两层都落在库里，进程或 mongod 重启后仍然有效。
//
// 冻结完成时另存一份受保护集合的记录 id（seal）：放行前据此找出冻结期间被删除的记录，与迁移处于哪个阶段无关。

const mongoose = require('mongoose');
const { COLLECTIONS } = require('../accountAudit/snapshot');
const { LedgerMigrationError } = require('./errors');

const { EJSON } = mongoose.mongo.BSON;
const BOUNDARY = 'ledgerwriteboundaries';
const BOUNDARY_ID = 'ledger';
// 每个集合一份 id 清单，单独成文档：应用每次写库都读边界文档，清单不放在里面
const SEAL_PREFIX = 'seal:';
// 账本五个集合 + 由账本推导的记录；与挂了 ledgerWriteGuard 的模型一致（ledgerMigration.test.js 核对）
const PROTECTED_COLLECTIONS = Object.freeze([...Object.values(COLLECTIONS), 'rebalancerecords', 'alertevents']);
const FENCE_FIELD = '__portomind_ledger_frozen__';
const FENCE = Object.freeze({ $jsonSchema: { required: [FENCE_FIELD], description: '账本迁移冻结中：LEDGER_WRITE_FROZEN' } });

const DRAIN_MS = 90_000;
// 没有进程持锁却仍有半成品：没人会再来收尾，不必等满
const ORPHAN_MS = 3_000;
const POLL_MS = 250;
const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });

const isFence = options => options?.validator?.$jsonSchema?.required?.[0] === FENCE_FIELD;

async function readBoundary(db) {
  return await db.collection(BOUNDARY).find({ _id: BOUNDARY_ID }).next() || { _id: BOUNDARY_ID, state: 'open', fences: [] };
}

const setBoundary = (db, fields) => db.collection(BOUNDARY).updateOne({ _id: BOUNDARY_ID }, { $set: fields }, { upsert: true });

async function collectionOptions(db) {
  const listed = await db.listCollections({}).toArray();
  return new Map(listed.map(item => [item.name, item.options || {}]));
}

/** 尚未结束的写入：持有未过期账户锁的进程、未收尾的导入与划转。 */
async function activeWriters(db) {
  const ids = async (name, filter) => (await db.collection(name).find(filter).project({ _id: 1 }).toArray()).map(doc => String(doc._id));
  return {
    locks: await ids('ledgerlocks', { _id: /^(account|import-batch):/, expiresAt: { $gt: new Date() } }),
    batches: await ids(COLLECTIONS.importBatches, { status: 'committing' }),
    legs: await ids(COLLECTIONS.transferLegs, { status: { $in: ['pending', 'consuming'] } }),
    transactions: await ids(COLLECTIONS.transactions, { status: 'pending' })
  };
}

const busy = writers => Object.values(writers).some(ids => ids.length);

async function raiseFences(db, boundary) {
  const options = await collectionOptions(db);
  const recorded = new Map((boundary.fences || []).map(item => [item.collection, item]));
  for (const name of PROTECTED_COLLECTIONS) {
    const { validator = {}, validationLevel = 'strict', validationAction = 'error' } = options.get(name) || {};
    if (!isFence(options.get(name))) {
      // 校验器含 $ 开头的键，以字符串保存
      recorded.set(name, { collection: name, validator: EJSON.stringify(validator), validationLevel, validationAction });
    }
  }
  // 先记下原有选项再替换：中断后重跑不会把冻结用的校验器当成原有选项
  await setBoundary(db, { fences: [...recorded.values()] });
  for (const name of PROTECTED_COLLECTIONS) {
    if (isFence(options.get(name))) continue;
    if (!options.has(name)) await db.createCollection(name);
    await db.command({ collMod: name, validator: FENCE, validationLevel: 'strict', validationAction: 'error' });
  }
}

const idsOf = async (db, name) => (await db.collection(name).find({}).project({ _id: 1 }).toArray()).map(doc => String(doc._id));

/** 记下冻结时的记录；sealedAt 表示冻结已完整做完（含在途写入复核）。 */
async function takeSeal(db, now) {
  for (const name of PROTECTED_COLLECTIONS) {
    await db.collection(BOUNDARY).updateOne({ _id: `${SEAL_PREFIX}${name}` }, { $set: { ids: await idsOf(db, name) } }, { upsert: true });
  }
  await setBoundary(db, { sealedAt: now });
}

/** 冻结完成之后不见了的记录 → [{ collection, ids }]；冻结没有做完时无从比较，返回空。 */
async function missingSinceSeal(db) {
  if (!(await readBoundary(db)).sealedAt) return [];
  const missing = [];
  for (const name of PROTECTED_COLLECTIONS) {
    const seal = await db.collection(BOUNDARY).find({ _id: `${SEAL_PREFIX}${name}` }).next();
    const present = new Set(await idsOf(db, name));
    const ids = seal.ids.filter(id => !present.has(id));
    if (ids.length) missing.push({ collection: name, ids });
  }
  return missing;
}

/**
 * 放行：恢复各集合原有校验器，再把边界改为开放。中断后重跑即可。是否允许放行由调用方判断（index.js）。
 */
async function openBoundary(db, now = new Date()) {
  const boundary = await readBoundary(db);
  const options = await collectionOptions(db);
  for (const { collection, validator, validationLevel, validationAction } of boundary.fences || []) {
    if (isFence(options.get(collection))) {
      await db.command({ collMod: collection, validator: EJSON.parse(validator), validationLevel, validationAction });
    }
  }
  const left = [...await collectionOptions(db)].filter(([, item]) => isFence(item)).map(([name]) => name);
  if (left.length) throw new LedgerMigrationError('FENCE_REMAINS', `集合 ${left.join('、')} 仍带有冻结校验器，且没有原有选项记录；请人工以 collMod 清除后重试`);
  await setBoundary(db, { state: 'open', openedAt: now, fences: [], sealedAt: null });
  await db.collection(BOUNDARY).deleteMany({ _id: { $in: PROTECTED_COLLECTIONS.map(name => `${SEAL_PREFIX}${name}`) } });
}

/**
 * 冻结：关闭新写入 → 等在途写入结束 → 数据库级拦截 → 复核 → 记下记录清单。
 * 失败时恢复开放，不留半冻结状态。完整冻结过的直接返回；中断在半途的（清单尚未记下）从头检查在途写入。
 * @param {object} options { backup: 备份标识（必填，记入边界）, drainMs }
 */
async function closeBoundary(db, { backup, drainMs = DRAIN_MS, now = () => new Date() }) {
  const current = await boundaryStatus(db);
  if (current.closed) return readBoundary(db);
  // 已记过清单：迁移可能已经写过账本（如放行在半途中断），只补拦截，不重记清单，失败时也不开放
  const sealed = Boolean(current.sealedAt);
  if (!sealed) {
    // 已是 frozen 的不退回 draining：收尾阶段允许持锁者写入
    if (current.state !== 'frozen') await setBoundary(db, { state: 'draining', backup });
    const started = Date.now();
    let writers = await activeWriters(db);
    while (busy(writers) && Date.now() - started < (writers.locks.length ? drainMs : Math.min(drainMs, ORPHAN_MS))) {
      await pause(POLL_MS);
      writers = await activeWriters(db);
    }
    if (busy(writers)) {
      await openBoundary(db, now());
      throw new LedgerMigrationError('WRITERS_ACTIVE', '仍有进行中或中断未收尾的写入，没有冻结：请先让导入完成或回收后重试', [writers]);
    }
  }
  if (current.state !== 'frozen') await setBoundary(db, { state: 'frozen', frozenAt: now() });
  await raiseFences(db, await readBoundary(db));
  const writers = await activeWriters(db);
  if (busy(writers)) {
    if (!sealed) await openBoundary(db, now());
    throw new LedgerMigrationError('WRITERS_ACTIVE', '冻结瞬间有新的写入落库；请确认旧进程全部停止后重试', [writers]);
  }
  if (!sealed) await takeSeal(db, now());
  return readBoundary(db);
}

/** 两层是否都处于冻结状态，且冻结已完整做完。 */
async function boundaryStatus(db) {
  const boundary = await readBoundary(db);
  const options = await collectionOptions(db);
  const unfenced = PROTECTED_COLLECTIONS.filter(name => !isFence(options.get(name)));
  return { ...boundary, unfenced, closed: boundary.state === 'frozen' && !unfenced.length && Boolean(boundary.sealedAt) };
}

module.exports = { PROTECTED_COLLECTIONS, closeBoundary, openBoundary, boundaryStatus, readBoundary, missingSinceSeal };
