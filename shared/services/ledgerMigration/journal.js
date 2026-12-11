// 迁移记录与原账本存档（TASK-123）。
// - ledgermigrations：每次迁移一条（_id = 映射版本#第几次），记录阶段与所用映射；
// - ledgermigrationbaselines：迁移前五个集合的全部文档。写入任何业务数据之前先存齐，并与映射记载的快照摘要核对，
//   因此任何时刻中断都能继续或恢复，核对与回退也不依赖本次写入的结果。
// 两个集合在迁移完成后保留（追溯原组合与来源账户、回退），不参与任何业务读取。

const { COLLECTIONS } = require('../accountAudit/snapshot');
const { digest } = require('../accountAudit/digest');
const { LedgerMigrationError } = require('./errors');

const RUNS = 'ledgermigrations';
const BASELINES = 'ledgermigrationbaselines';
const CHUNK = 500;

// recording 存档中（未动业务数据）→ applying → applied（已核对，未放行）→ completed（已放行）；
// applying / applied / completed → rolling_back → rolled_back
const UNFINISHED = Object.freeze(['recording', 'applying', 'applied', 'rolling_back']);

const runsOf = db => db.collection(RUNS).find({}).sort({ startedAt: 1, _id: 1 }).toArray();

async function setRun(db, run, fields) {
  await db.collection(RUNS).updateOne({ _id: run._id }, { $set: fields });
  Object.assign(run, fields);
}

/** 登记一次新的迁移；同一映射回退后可再次执行，次数加一。 */
async function startRun(db, { mapping, boundary, previous, now }) {
  const run = {
    _id: `${mapping.mappingVersion}#${previous.length + 1}`,
    mappingVersion: mapping.mappingVersion,
    snapshotFingerprint: mapping.snapshot.fingerprint,
    state: 'recording',
    backup: boundary.backup,
    frozenAt: boundary.frozenAt,
    startedAt: now,
    mapping
  };
  await db.collection(RUNS).insertOne(run);
  return run;
}

async function recordBaseline(db, run, data) {
  await db.collection(BASELINES).deleteMany({ runId: run._id });
  for (const key of Object.keys(COLLECTIONS)) {
    for (let start = 0; start < data[key].length; start += CHUNK) {
      await db.collection(BASELINES).insertMany(data[key].slice(start, start + CHUNK).map(doc => ({
        _id: `${run._id}|${key}|${doc._id}`, runId: run._id, collection: key, docId: doc._id, doc
      })));
    }
  }
}

/** 读回原账本存档；与映射记载的快照摘要不符即不可信，拒绝使用。 */
async function readBaseline(db, run) {
  const data = {};
  for (const [key, name] of Object.entries(COLLECTIONS)) {
    const entries = await db.collection(BASELINES).find({ runId: run._id, collection: key }).sort({ docId: 1 }).toArray();
    data[key] = entries.map(entry => entry.doc);
    const expected = run.mapping.snapshot.collections.find(item => item.name === name);
    if (digest(data[key]) !== expected.hash) {
      throw new LedgerMigrationError('BASELINE_CORRUPT', `迁移前存档与核验快照不符（${name}）：不能据此继续或回退，请用备份恢复`);
    }
  }
  return data;
}

module.exports = { RUNS, BASELINES, UNFINISHED, runsOf, setRun, startRun, recordBaseline, readBaseline };
