// 完整批次预览（代码审查 T5 自 index.js 拆出）：计算全部行的处置、阻塞原因、拆批与 previewToken / 账本指纹。
// 只读，不写库；确认（confirm.js）在导入锁内重算同一预览并核对。

const { IMPORT_COMMIT_LIMIT, IMPORT_PREVIEW_LIMIT, IMPORT_DISPOSITIONS, IMPORT_TIME_ZONE_CHOICES } = require('../../constants/import.constants');
const standardCsv = require('./standardCsv');
const { describeAccounts } = require('../brokerageAccount.service');
const { requireImportAccount, assertAccountScope, checkReportAccount } = require('./account');
const { skipCommittedRows, skipCommittedRefs, matchRows, applyResolutions } = require('./matching');
const { sourceRefOf, applyCorrections } = require('./corrections');
const transfers = require('./transfers');
const { pairRows, enforcePairIntegrity } = require('./pairing');
const { enforceTransferPairIntegrity } = require('./transferPairGuard');
const { FX_PAIR_SPEC } = require('./fxPairSpec');
const { businessError, sha256, markReview, ledgerKeyOf } = require('./common');
const { PARSERS, decodeFile, applySymbolMap, validateInput } = require('./input');
const { applyVerifiedMappings } = require('./brokerSymbolMapping');
const { resolveAssets, rawHashOf, applyCashDerivation, applyFeeResolution, applyRateCheck } = require('./candidates');
const { probeOf, validateLedger } = require('./ledger');
const { buildInstrumentIssues } = require('./instrumentIssues');
const { openingStampOf } = require('../transaction/accountOpening');
const { assignChronologicalSequence, planBatches, firstBatchProblem } = require('./batching');
const { assignRowIdentities, applyHeldRows, applyApprovalGate } = require('./heldRows');

// 预览口径版本，计入 previewToken：匹配或重放口径改变时递增，旧口径下生成的预览一律不能确认。
// account-1（TASK-119）：匹配、重放、指纹都以券商账户为界（此前以组合为界）。
const PREVIEW_SCOPE = 'account-1';

// 部分确认（#170）：只放宽这两类「行级」阻塞，整批问题（缺列、时区待确认、首批不成立）仍然阻塞。
const ROW_LEVEL_BLOCKS = Object.freeze(['ROW_ERRORS', 'UNRESOLVED_REVIEW']);

function ledgerFingerprintOf({ accountId, ledger, matchedIds, epoch }) {
  const ledgerKeys = ledger.map(ledgerKeyOf).sort();
  return sha256({ accountId, ledgerKeys, matched: [...matchedIds].sort(), epoch: epoch || null });
}

function publicCandidate(row) {
  if (!row.candidate) return null;
  const c = row.candidate;
  return {
    activityType: c.activityType,
    action: c.action,
    kind: c.kind,
    symbol: c.symbol || c.rawSymbol || null,
    // #110：报表原代码（代码映射前）
    reportSymbol: c.mappedFrom || c.rawSymbol || null,
    // TASK-102：经代码映射替换前的报表代码
    mappedFrom: c.mappedFrom || null,
    date: c.date,
    dateKind: c.dateKind,
    timeZone: c.timeZone,
    timeZoneSource: c.timeZoneSource,
    localDate: c.localDate,
    localTime: c.localTime,
    settlementDate: c.settlementDate,
    settlementStatus: c.settlementStatus,
    quantity: c.quantity,
    price: c.price,
    splitRatio: c.splitRatio ?? null,
    grossAmount: c.grossAmount,
    fee: c.fee,
    feeSource: c.feeSource,
    cashAmount: c.cashAmount,
    cashCurrency: c.cashCurrency,
    cashAmountSource: c.cashAmountSource || null,
    // 跨币种成交的报表汇率（1 资产币种 = cashFxRate 现金币种）；同币种为 null
    cashFxRate: c.cashFxRate ?? null,
    // 券商净额与成交金额 ± 佣金的分币差异（保留，不改写净额）
    cashDifference: c.cashDifference ?? null,
    // 资金原因待补充（#173）：补助 / 冲正 / 费用返还的原因报表未写明；已补充为 null
    fundingReasonStatus: c.fundingReasonStatus ?? null,
    // #187：预扣税 / 退款类别（withheld / refund）及来源依据；非预扣税为 null
    withholdingKind: c.withholdingKind ?? null,
    withholdingSource: c.withholdingSource ?? null,
    externalId: c.externalId,
    pairGroup: c.pairGroup,
    // #188：不同报表代码的柜台转换（加元柜台 ↔ 美元 .U 柜台）的识别依据；非柜台转换为 null
    counterEvidence: c.counterEvidence ?? null,
    transferCost: c.transferCost ?? null,
    transferCostCurrency: c.transferCostCurrency ?? null,
    transferFxRate: c.transferFxRate ?? null,
    notes: c.notes
  };
}

/**
 * 计算完整预览（只读，不写库）。返回内部结构，previewImport / commitImport 共用。
 */
async function computePreview(requestedAccountId, input, options = {}) {
  const format = validateInput(input);
  assertAccountScope(input, requestedAccountId);
  const account = await requireImportAccount(requestedAccountId);
  const accountId = String(account._id);
  const partial = input.partial === true;
  // 修正文件对应的原行与下载时的导出值，取自同一输入、不带修正的预览
  const baseline = input.corrections ? await computePreview(requestedAccountId, { ...input, corrections: undefined }) : null;
  // TASK-183：续办批次的行级保护（options.held 待核对保持、options.approval 确认范围）；普通预览不传
  const { held = null, approval = null } = options;

  const file = decodeFile(input.file, format);
  const parser = PARSERS[format];
  const parsedProbe = await parser(file.content, { defaultTimeZone: input.timeZone || undefined });
  if (parsedProbe.headers.length === 0) throw businessError(400, 'EMPTY_IMPORT_FILE', '文件为空或缺少表头');
  if (format !== 'standard' && input.mapping && Object.keys(input.mapping).length) {
    throw businessError(400, 'INVALID_MAPPING', `format ${format} does not accept a column mapping`);
  }
  const mappingError = format === 'standard' ? standardCsv.validateMapping(input.mapping, parsedProbe.headers.length) : null;
  if (mappingError) throw businessError(400, 'INVALID_MAPPING', mappingError);
  const parsed = input.mapping && format === 'standard' ? await parser(file.content, { mapping: input.mapping, defaultTimeZone: input.timeZone || undefined }) : parsedProbe;
  if (parsed.rows.length === 0) throw businessError(400, 'EMPTY_IMPORT_FILE', '文件没有数据行');
  if (parsed.rows.length > IMPORT_PREVIEW_LIMIT) {
    throw businessError(413, 'IMPORT_FILE_TOO_LARGE', `单个文件最多 ${IMPORT_PREVIEW_LIMIT} 行`);
  }
  for (const row of parsed.rows) row.sourceRef = sourceRefOf(accountId, format, row);
  const correctionReport = baseline
    ? applyCorrections({ corrections: input.corrections, rows: parsed.rows, baselineRows: baseline.rows, defaultTimeZone: input.timeZone || undefined })
    : null;
  const mappedColumns = new Set(Object.values(parsed.mapping));
  // 标的 / 数量 / 单价 / 金额按活动类型逐行校验（现金类文件可以没有数量单价列）；
  // 只有划转行的文件（TASK-099）不涉及现金，可以不映射币种列
  const onlyTransfers = parsed.rows.length > 0 && parsed.rows.every(row => row.candidate?.isTransfer);
  const missingColumns = parsed.missingColumns || ['activity_type', 'trade_date', ...(onlyTransfers ? [] : ['cash_currency'])]
    .filter(key => !mappedColumns.has(key));

  const resolutions = input.resolutions || {};
  const rows = parsed.rows.map((row, index) => ({
    ...row,
    sequence: index,
    // 解析器可把已识别但没有账本影响的行标为 skip（如零份额零金额的 Questrade CBR），保留原行不入账
    disposition: row.error ? 'error' : (row.skip ? 'skip' : 'pending'),
    code: row.error?.code ?? row.skip?.code,
    reason: row.error?.reason ?? row.skip?.reason
  }));
  assignChronologicalSequence(rows);

  // TASK-096：报表有成交时间但无时区 → 待用户确认北京 / 多伦多时区（文件级 timeZone），确认前不猜时刻。
  for (const row of rows) {
    if (row.disposition !== 'pending' || !row.candidate.needsTimeZone) continue;
    markReview(row, 'TIME_ZONE_UNCONFIRMED', '报表有成交时间但没有时区：请确认按北京或多伦多时间解读', ['timeZone', 'skip']);
  }

  // #170：原报表行已入账（含修正后入账）→ 显示已有结果，不再写入
  const committedRefs = await skipCommittedRefs(rows, { accountId });
  const accountCheck = await checkReportAccount(rows, account, format);
  // 其他账户的行已跳过，不再要求确认时区
  const requiresTimeZone = rows.some(row => row.code === 'TIME_ZONE_UNCONFIRMED');

  applySymbolMap(rows, input.symbolMap || {});
  // #184：未显式映射的行复用同券商同格式的已核实映射（依据随行返回）
  await applyVerifiedMappings(rows, { broker: account.broker, format });
  await resolveAssets(rows);
  // #215：按报表代码解析不到资产的行，复用键完全匹配的已核实映射后再解析一次
  const remapped = await applyVerifiedMappings(rows, { broker: account.broker, format, unresolved: true });
  if (remapped.length) await resolveAssets(remapped);
  for (const row of rows) {
    if (row.disposition !== 'pending') continue;
    const resolution = resolutions[row.rowKey];
    applyFeeResolution(row, resolution);
    if (row.disposition === 'pending') applyRateCheck(row, resolution);
    if (row.disposition === 'pending' || row.code === 'CURRENCY_MISMATCH') {
      applyCashDerivation(row);
      row.rawHash = rawHashOf(row.candidate);
    }
  }
  for (const row of rows) {
    if (row.disposition === 'review' && row.code === 'FEE_UNKNOWN') row.rawHash = rawHashOf({ ...row.candidate, fee: null });
  }
  assignRowIdentities(rows);
  // 决定 8：已入账的报表行（账户 + 行号 + 内容）自动跳过，重新上传同一文件即续传下一批
  const committedKeys = [...committedRefs, ...await skipCommittedRows(rows, { accountId })];
  // TASK-101：换汇两端配对（显式组号 / 用户指定 / 同账户同日唯一建议）；未配对端进入待核对
  pairRows(rows, FX_PAIR_SPEC, resolutions);
  // 划转行（TASK-099）不参与成交匹配，由 transfers.resolveTransfers 配对 / 暂存 / 核对承接成本
  for (const row of rows) {
    if (row.disposition === 'pending' && transfers.isTransferRow(row)) row.disposition = 'transfer';
  }
  const matchedIds = await matchRows(rows, { accountId });

  for (const row of rows) {
    if (row.disposition === 'pending') row.disposition = 'add';
  }
  // 用户对 review 行的显式决议：skip / add / update（#95）；同日顺序决议在 validateLedger 内处理（#96）
  applyHeldRows(rows, held, resolutions);
  applyResolutions(rows, resolutions);
  applyApprovalGate(rows, approval);
  const transferPlan = await transfers.resolveTransfers(rows, {
    account, resolutions, probeOf
  });
  // 划转行在 resolveTransfers 之后才落到 add / stage：确认范围也要对它们再核对一次（幂等）
  applyApprovalGate(rows, approval);
  const liveProbes = () => transferPlan.extraProbes.filter(probe => rows.find(row => row.rowKey === probe.importRowKey)?.disposition === 'add');
  // 重放 → 成对写入校验 → 必要时重放，直到收敛：一端在重放中失败，另一端即使自己通过也不得单独写入（#188）。
  // 降级一端会改变后续行的账本可行性，所以每次降级之后都重新重放（每轮至少降级一行，必然收敛）。
  let replay = await validateLedger(rows, accountId, resolutions, liveProbes());
  for (;;) {
    // 换汇两端要么都写入、要么都不写入（TASK-101）
    enforcePairIntegrity(rows, FX_PAIR_SPEC, resolutions);
    // 证券划转两端同理；暂存对端的伴随写入随本端失败一并丢弃（划转一端在本账户校验失败时，对端不得单独写入）
    const guard = enforceTransferPairIntegrity(rows, { resolutions, partnerWrites: transferPlan.partnerWrites });
    transferPlan.partnerWrites = guard.partnerWrites;
    if (!guard.changed) break;
    replay = await validateLedger(rows, accountId, resolutions, liveProbes());
  }
  const { ledger, positionsAfter } = replay;

  const counts = { ...Object.fromEntries(IMPORT_DISPOSITIONS.map(disposition => [disposition, 0])), total: rows.length };
  for (const row of rows) counts[row.disposition] += 1;
  const blockingReasons = [];
  if (missingColumns.length) blockingReasons.push({ code: 'MISSING_COLUMNS', reason: `未映射必需列：${missingColumns.join(', ')}` });
  if (requiresTimeZone && rows.some(row => row.code === 'TIME_ZONE_UNCONFIRMED' && row.disposition === 'review')) {
    blockingReasons.push({ code: 'TIME_ZONE_REQUIRED', reason: '报表有成交时间但没有时区，请确认北京或多伦多时区' });
  }
  if (counts.error) blockingReasons.push({ code: 'ROW_ERRORS', reason: `${counts.error} 行存在错误` });
  if (counts.review) blockingReasons.push({ code: 'UNRESOLVED_REVIEW', reason: `${counts.review} 行待核对` });
  const batches = planBatches(rows);
  // 部分确认时，错误行与待核对行不阻塞（其余行仍须通过首批与非空校验）
  const isHard = reason => !partial || !ROW_LEVEL_BLOCKS.includes(reason.code);
  if (!blockingReasons.some(isHard)) {
    const problem = firstBatchProblem(rows, batches, ledger, transferPlan.extraProbes);
    if (problem) blockingReasons.push({ code: 'FIRST_BATCH_INVALID', reason: problem });
  }
  if (!blockingReasons.some(isHard) && counts.add + counts.update + counts.stage === 0) {
    blockingReasons.push({ code: 'NOTHING_TO_IMPORT', reason: '没有需要写入的流水' });
  }

  const previewToken = sha256({
    scope: PREVIEW_SCOPE,
    accountId,
    // 账户改名、改归属不影响预览；券商或标识被更正后须重新核对报表
    identity: [account.broker, account.accountKeyHash],
    accountCheck: accountCheck.status,
    format,
    // partial 决定哪些阻塞放行：预览与确认不一致须作为输入变化（409）而不是晚到的 IMPORT_BLOCKED（422）
    partial,
    rows: rows.map(row => [row.rowKey, row.disposition, row.code || null, row.rawHash || null, row.candidate?.notes || null, row.targetId || null, row.orderRank ?? null, row.pair?.groupId || null,
      row.transfer ? [row.pairKey || null, row.transfer.partner?.id || null, row.transfer.carryCost ?? null, row.transfer.fxRate ?? null] : null]),
    counterpartAccountIds: transferPlan.counterpartAccountIds
  });
  const ledgerFingerprint = ledgerFingerprintOf({
    accountId, ledger, matchedIds: [...committedKeys, ...matchedIds, ...transferPlan.fingerprintKeys],
    // 账户期初录入、更正或被历史取代（#185）同样使旧预览作废
    epoch: [account.ledgerEpoch, openingStampOf(account)].filter(Boolean).join('|') || undefined
  });

  // #110：标的缺失 / 无法识别的行按报表标的分组（不改处置）
  const instrumentIssues = await buildInstrumentIssues(rows, { accountId });

  return {
    format,
    file,
    instrumentIssues,
    account,
    accountId,
    accountCheck,
    rows,
    counts,
    batches,
    blocking: blockingReasons.some(isHard),
    partial,
    corrections: correctionReport,
    blockingReasons,
    previewToken,
    ledgerFingerprint,
    headers: parsed.headers,
    mapping: parsed.mapping,
    requiresTimeZone,
    positionsAfter,
    transferPlan
  };
}

async function toPreviewResponse(preview) {
  const [sourceAccount] = await describeAccounts([preview.account]);
  return {
    previewToken: preview.previewToken,
    ledgerFingerprint: preview.ledgerFingerprint,
    // TASK-119：当前券商账户，及报表标识与它的核对结果（requiresConfirmation 时确认请求须带 confirmedAccountId）
    sourceAccount,
    accountCheck: preview.accountCheck,
    requiresTimeZone: preview.requiresTimeZone,
    timeZoneOptions: [...IMPORT_TIME_ZONE_CHOICES],
    fileName: preview.file.name,
    format: preview.format,
    headers: preview.headers,
    mapping: preview.mapping,
    rows: preview.rows.map(row => ({
      rowKey: row.rowKey,
      rowNumber: row.rowNumber,
      rowNumberKind: row.rowNumberKind,
      // TASK-183：不依赖行号的行身份（rawHash#序号），续办批次据此认出同一笔活动
      identity: row.identity || null,
      heldFrom: row.heldFrom || null,
      fileLine: row.fileLine,
      disposition: row.disposition,
      code: row.code || null,
      reason: row.reason || null,
      options: row.options || [],
      resolved: Boolean(row.resolved),
      // #170：修正文件对这一行的处理结果（applied / unchanged / rejected / already_imported）；无修正为 null
      correction: row.correction || null,
      matches: row.matches || [],
      duplicateOf: row.duplicateOf || null,
      targetId: row.targetId || null,
      orderConflict: row.orderConflict || null,
      orderResolved: row.orderResolved || null,
      transfer: row.transfer || null,
      splitEffect: row.splitEffect || null,
      // TASK-101：成对流水的另一端与配对来源（explicit / user / suggested）；未配对时的可选另一端
      pair: row.pair || null,
      pairCandidates: row.pairCandidates || [],
      // TASK-102：待提供（SYMBOL_UNMAPPED）或已采用代码映射的行对应的 symbolMap 键
      symbolMapKey: row.symbolMapKey || null,
      // #184：采用已核实映射时的来源与核实依据（可回查）；显式 symbolMap 或无映射为 null
      symbolMapSource: row.symbolMapSource || null,
      // #110：所属标的问题组（instrumentIssues[].key）；不属于任何组为 null
      instrumentKey: row.instrumentKey || null,
      candidate: publicCandidate(row)
    })),
    // #110：待添加标的（missing）/ 待匹配已有标的（match）分组
    instrumentIssues: preview.instrumentIssues,
    positionsAfter: preview.positionsAfter,
    counts: preview.counts,
    blocking: preview.blocking,
    // #170：部分确认模式（错误 / 待核对行留在原批次，只确认可成立的行）与修正文件处理汇总
    partial: preview.partial,
    corrections: preview.corrections,
    blockingReasons: preview.blockingReasons,
    commitLimit: IMPORT_COMMIT_LIMIT,
    // 全部批次待写入的来源流水总数（add / update / stage）
    writeCount: preview.batches.reduce((sum, batch) => sum + batch.count, 0),
    batches: preview.batches.map(({ index, count, firstRowNumber, lastRowNumber }) => ({ index, count, firstRowNumber, lastRowNumber })),
    requiresSplit: preview.batches.length > 1,
    // TASK-099：确认时一并写入的对端账户（暂存一端所在账户）
    counterpartAccountIds: preview.transferPlan.counterpartAccountIds
  };
}

async function previewImport(accountId, input) {
  return toPreviewResponse(await computePreview(accountId, input));
}

module.exports = { computePreview, toPreviewResponse, previewImport };
