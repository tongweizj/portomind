// 证券划转成对写入保护（#188；#186 双端转户可直接复用，不要另写第二份保护）。
//
// 约束：一笔划转由转出端与转入端两行组成，两行要么都写入账本、要么都不写入。
// 配对（transfers.resolveTransfers）发生在账本重放之前；重放（ledger.validateLedger）之后才知道某一端是否
// 能成立（持仓不足、拆股前提不成立、顺序待确认），因此这里必须在重放之后、按最终处置再校验一次：
// - 同一对（row.pairKey，或解析阶段识别出的 candidate.pairGroup / fields.pair_group）里有任一端不是 add
//   （error / review / 用户跳过；已入账或同文件重复而被跳过的一端不算阻塞，剩余一端按既有逻辑暂存 / 核对），另一端即便自己通过重放也不得写入或暂存 → 改为待核对
//   TRANSFER_PAIR_BLOCKED（只能跳过）；用户已对本端选择跳过则一并跳过（TRANSFER_PARTNER_SKIPPED）；
// - 与暂存对端（partnerWrites，另一端在服务端暂存、跨文件到达）配对的行失败时，该暂存对端的伴随写入一并丢弃。
// 降级会改变后续行的账本可行性（例如依赖转入份额的卖出），调用方须在 changed === true 时重新重放并再次校验，直到收敛。
// 对称约束的来源：同账户 BRW 柜台转换（#188）、跨账户划转（#99）、RESP 双端转户（#186）都经由 pairKey / pairGroup 接入。

const { markReview } = require('./common');

const WRITABLE_STATES = ['add'];
// 已入账 / 同文件重复的伙伴端不是阻塞：账本里已经有它（或它的另一份），剩余一端交给既有的暂存 / 承接成本逻辑处理
const SATISFIED_SKIP_CODES = ['ALREADY_IMPORTED', 'DUPLICATE_IN_FILE'];
const isSatisfied = row => row.disposition === 'skip' && SATISFIED_SKIP_CODES.includes(row.code);

function groupKeyOf(row) {
  return row.pairKey || row.candidate?.pairGroup || row.fields?.pair_group || null;
}

function isTransferLeg(row) {
  return Boolean(row.candidate?.isTransfer) || Boolean(row.candidate?.cashTransfer) || Boolean(row.fields?.pair_group && /^transfer_(in|out)$/.test(row.fields.activity_type || ''));
}

/**
 * 重放之后强制成对写入。就地修改行，返回 { changed, partnerWrites }：
 * changed 为 true 表示有行被降级，须重新重放；partnerWrites 为仍有效的暂存对端伴随写入。
 * @param {object[]} rows 全部预览行
 * @param {{ resolutions?: object, partnerWrites?: object[] }} ctx
 */
function enforceTransferPairIntegrity(rows, { resolutions = {}, partnerWrites = [] } = {}) {
  const groups = new Map();
  for (const row of rows) {
    if (!isTransferLeg(row)) continue;
    const key = groupKeyOf(row);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  let changed = false;
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const blocker = members.find(row => !WRITABLE_STATES.includes(row.disposition) && row.disposition !== 'stage' && !isSatisfied(row));
    if (!blocker) continue;
    for (const row of members) {
      if (!WRITABLE_STATES.includes(row.disposition) && row.disposition !== 'stage') continue;
      changed = true;
      if (resolutions[row.rowKey]?.action === 'skip') {
        row.disposition = 'skip';
        row.code = 'TRANSFER_PARTNER_SKIPPED';
        row.reason = `划转另一端（第 ${blocker.rowNumber} 行）不入账，本端一并跳过`;
        row.resolved = true;
      } else {
        markReview(row, 'TRANSFER_PAIR_BLOCKED',
          `划转另一端（第 ${blocker.rowNumber} 行）${describeBlock(blocker)}，单端不能入账：请先处理另一端，或两端一并跳过`, ['skip']);
      }
    }
  }
  const byKey = new Map(rows.map(row => [row.rowKey, row]));
  const kept = partnerWrites.filter(write => byKey.get(write.rowKey)?.disposition === 'add');
  return { changed: changed || kept.length !== partnerWrites.length, partnerWrites: kept };
}

function describeBlock(row) {
  if (row.disposition === 'skip') return '已跳过或已入账';
  if (row.disposition === 'error') return `存在错误（${row.code || '未知'}）`;
  return `待核对（${row.code || '未知'}）`;
}

module.exports = { enforceTransferPairIntegrity };
