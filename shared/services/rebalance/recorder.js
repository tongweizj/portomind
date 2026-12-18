const mongoose = require('mongoose');
const RebalanceRecord = require('../../models/rebalanceRecord');
const { businessError } = require('../transactionImport/common');

async function createRecord(portfolioId, mode, suggestions, metadata = {}) {
  return new RebalanceRecord({
    portfolioId,
    mode,
    suggestions,
    status: 'PENDING',
    ...metadata
  }).save();
}

function assertRecordId(recordId) {
  if (!mongoose.Types.ObjectId.isValid(recordId)) {
    throw businessError(400, 'INVALID_REBALANCE_RECORD_ID', '再平衡记录 id 无效');
  }
}

/** 条件更新单条记录的状态；条件不满足时由 reject(record) 说明原因。 */
async function transition(recordId, filter, $set, reject) {
  assertRecordId(recordId);
  const updated = await RebalanceRecord.findOneAndUpdate({ _id: recordId, ...filter }, { $set }, { returnDocument: 'after' }).lean();
  if (updated) return updated;
  const record = await RebalanceRecord.findById(recordId).lean();
  if (!record) throw businessError(404, 'REBALANCE_RECORD_NOT_FOUND', '再平衡记录不存在');
  throw reject(record);
}

/** 在最近一次调仓之前（含同时）生成的建议基于调仓前的持仓，已失效。 */
function isSuperseded(timestamp, lastExecutedAt) {
  return Boolean(lastExecutedAt) && new Date(timestamp) <= new Date(lastExecutedAt);
}

/** 为记录补上 superseded：待确认但已被后续调仓取代（状态本身不改写，取消标记即恢复）。 */
async function withSuperseded(records) {
  const portfolioIds = [...new Set(records.filter(item => item.status === 'PENDING').map(item => String(item.portfolioId)))];
  const lastExecutedAt = new Map(await Promise.all(portfolioIds.map(async id => [id, await getLastExecutedAt(id)])));
  return records.map(item => ({
    ...item,
    superseded: item.status === 'PENDING' && isSuperseded(item.timestamp, lastExecutedAt.get(String(item.portfolioId)))
  }));
}

/**
 * 标记为已调仓：只改记录状态，不写任何流水（成交由用户在券商账户中录入或导入）。
 * 时间间隔阈值与「上次再平衡」以最近一条 EXECUTED 记录的 executedAt 计。
 */
async function markAdjusted(recordId) {
  assertRecordId(recordId);
  const record = await RebalanceRecord.findById(recordId).lean();
  if (record?.status === 'PENDING' && isSuperseded(record.timestamp, await getLastExecutedAt(record.portfolioId))) {
    throw businessError(409, 'REBALANCE_RECORD_SUPERSEDED', '这条建议生成于最近一次调仓之前，已不适用；请重新生成建议');
  }
  return transition(recordId, { status: 'PENDING' }, { status: 'EXECUTED', executedAt: new Date() },
    () => businessError(409, 'REBALANCE_RECORD_NOT_PENDING', '只有待确认的建议可以标记为已调仓，请刷新后查看当前状态'));
}

/** 取消标记。停用前由系统写过交易的历史执行记录不可取消：它们对应真实存在的流水。 */
function unmarkAdjusted(recordId) {
  return transition(
    recordId, { status: 'EXECUTED', 'executedTransactionIds.0': { $exists: false } }, { status: 'PENDING', executedAt: null },
    record => (record.status === 'EXECUTED'
      ? businessError(409, 'REBALANCE_RECORD_HAS_TRADES', '该记录已有对应的交易流水，不能取消标记')
      : businessError(409, 'REBALANCE_RECORD_NOT_MARKED', '该记录没有标记为已调仓'))
  );
}

/** 最近一次调仓时间：已调仓记录中 executedAt 最新者；没有则为 null。 */
async function getLastExecutedAt(portfolioId) {
  const record = await RebalanceRecord.findOne({ portfolioId, status: 'EXECUTED' }).sort({ executedAt: -1, timestamp: -1 }).lean();
  return record?.executedAt || record?.timestamp || null;
}

async function getHistory(portfolioId, page = 1, pageSize = 20) {
  const skip = (page - 1) * pageSize;
  const [total, data] = await Promise.all([
    RebalanceRecord.countDocuments({ portfolioId }),
    RebalanceRecord.find({ portfolioId })
      .sort({ timestamp: -1, _id: -1 })
      .skip(skip)
      .limit(pageSize)
      .lean()
  ]);
  return { total, data: await withSuperseded(data) };
}

module.exports = { createRecord, markAdjusted, unmarkAdjusted, isSuperseded, withSuperseded, getLastExecutedAt, getHistory };
