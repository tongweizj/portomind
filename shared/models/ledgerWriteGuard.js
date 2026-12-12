// 写入边界的应用侧闸门（TASK-123）。受保护的模型挂上本插件后，任何入口（API、导入、cron、脚本）经模型写库之前
// 都先核对边界，不依赖逐路由、逐任务拦截。读不到边界状态即拒绝写入。
// Mongoose 6 的 bulkWrite 与原生驱动写入没有中间件：受保护集合不要使用它们
// （冻结期间的新增与修改仍有数据库级校验器兜底，见 services/ledgerMigration/boundary.js）。

const LedgerWriteBoundary = require('./ledgerWriteBoundary');

const QUERY_WRITES = Object.freeze([
  'updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace',
  'deleteOne', 'deleteMany', 'findOneAndDelete', 'findOneAndRemove', 'remove'
]);

async function boundaryState() {
  const doc = await LedgerWriteBoundary.findById(LedgerWriteBoundary.BOUNDARY_ID).lean();
  return doc?.state || 'open';
}

function frozenError() {
  const error = new Error('账本正在迁移，暂停新增、修改和删除；查看不受影响，本次操作没有写入，请在维护结束后重试');
  error.status = 423;
  error.code = 'LEDGER_WRITE_FROZEN';
  return error;
}

/** 开始一项新的写入或后台任务之前调用：收尾中或已冻结都拒绝。 */
async function assertLedgerOpen() {
  if (await boundaryState() !== 'open') throw frozenError();
}

/**
 * @param {object} [options] { duringDrain }：该集合只由持有账户锁的写入者修改，收尾阶段仍允许其写完。
 */
function ledgerWriteGuard(schema, { duringDrain = false } = {}) {
  const guard = async () => {
    const state = await boundaryState();
    if (state === 'frozen' || (state === 'draining' && !duringDrain)) throw frozenError();
  };
  schema.pre('save', guard);
  schema.pre('insertMany', guard);
  schema.pre(QUERY_WRITES, { query: true, document: false }, guard);
}

module.exports = { ledgerWriteGuard, assertLedgerOpen, boundaryState };
