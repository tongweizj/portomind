// 续办批次的行级保护（TASK-183）：
// 1. 行身份：rawHash + 同内容序号，不依赖行号，重传、重叠导出导致行号 / 日期区间变化后仍能认出同一笔活动；
// 2. 待核对保持：此前因疑似重复待核对的行，缺乏新证据（用户决议）时不因账本变化自动改判为可新增；
// 3. 确认范围：只写入用户确认过的预览里的行；映射或资产变化、账本变动后新冒出的写入行回到待核对。
// #184（映射 / 资产变化）与 #185（期初更正）通过 approvalSnapshotOf 与 session.invalidateApprovals 接入。

const { markReview } = require('./common');

// 由账本匹配产生的「疑似重复 / 对应旧流水」待核对原因；其余待核对（缺佣金、缺映射等）由输入决定，不在此列
const HELD_CODES = Object.freeze([
  'CASH_DUPLICATE', 'CASH_DUPLICATE_IN_FILE', 'DATE_ONLY_MATCH', 'LEGACY_CANDIDATE', 'MULTIPLE_CANDIDATES',
  'EXTERNAL_ID_CHANGED', 'EXTERNAL_ID_CONFLICT_IN_FILE', 'TRADE_CHANGED', 'AMOUNT_CHANGED', 'HELD_FOR_REVIEW'
]);

// stage = 划转一端在服务端暂存（resolveTransfers 之后才产生），同样受确认范围约束
const WRITABLE = Object.freeze(['add', 'update', 'stage']);

function assignRowIdentities(rows) {
  const seen = new Map();
  for (const row of rows) {
    if (!row.rawHash) continue;
    const ordinal = seen.get(row.rawHash) || 0;
    seen.set(row.rawHash, ordinal + 1);
    row.identity = `${row.rawHash}#${ordinal}`;
  }
}

/** 此前待核对、现在无故变成可新增的行 → 回到待核对；用户已给出决议的行不受影响。 */
function applyHeldRows(rows, held, resolutions) {
  if (!held) return;
  for (const row of rows) {
    const earlier = row.identity && held[row.identity];
    if (!earlier || row.disposition !== 'add' || resolutions[row.rowKey]) continue;
    markReview(row, 'HELD_FOR_REVIEW',
      `此前待核对（${earlier.reason || earlier.code}），账本变化后没有新证据说明它不是重复：确认为另一笔活动请选择新增，否则跳过`, ['add', 'skip']);
    row.matches = [];
    row.heldFrom = earlier;
  }
}

/** 批准快照：映射、资产或处置变化即视为与确认时不同，须重新核对。 */
function approvalSnapshotOf(row) {
  return {
    key: row.identity,
    disposition: row.disposition,
    symbol: row.candidate?.symbol || null,
    currency: row.asset?.currency || row.candidate?.cashCurrency || null,
    assetId: row.asset?._id ? String(row.asset._id) : null
  };
}

/** 只放行确认过的行；未确认或与确认时不一致的可写入行回到待核对（由后续确认重新核对）。 */
function applyApprovalGate(rows, approval) {
  if (!approval) return;
  const approved = new Map(approval.rows.map(item => [item.key, item]));
  for (const row of rows) {
    if (!WRITABLE.includes(row.disposition)) continue;
    const before = approved.get(row.identity);
    if (!before) {
      markReview(row, 'RECHECK_REQUIRED', '该行不在已确认的预览范围内（账本或映射变化后新出现的可写入行），请重新核对', ['add', 'skip']);
      continue;
    }
    const now = approvalSnapshotOf(row);
    const changed = ['disposition', 'symbol', 'currency', 'assetId'].filter(field => now[field] !== before[field]);
    if (changed.length) {
      markReview(row, 'RECHECK_REQUIRED', `该行相对确认时已变化（${changed.join('、')}），请重新核对`, ['add', 'skip']);
    }
  }
}

module.exports = { HELD_CODES, assignRowIdentities, applyHeldRows, applyApprovalGate, approvalSnapshotOf };
