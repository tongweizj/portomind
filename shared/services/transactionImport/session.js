// 可续办的导入批次（TASK-183 / Spec #182）。原文件与用户决议持久保存；预览仍由服务端重算（账本是事实来源），
// 因此关闭页面后重新打开、写入中断后重试，看到的都是「当前账本 + 保存的决议」下的逐行状态。
//
// - 创建：上传一次原文件，保存文件、映射、决议；返回预览与逐行状态。
// - 重开：重算预览，并用 session.held 保持「此前待核对」的行（缺乏新证据不改判），保留确认另一笔活动的入口。
// - 确认：用户确认同一份预览后，记录确认范围（approval），由系统按每次 IMPORT_COMMIT_LIMIT 分批写入并保存进度；
//   每批写入前重算预览，只放行确认范围内且未变化的行，其余回到待核对（applyApprovalGate）。
// - 恢复：写入中断 / 超时 / 并发后，进度只由账本（已入账行）得出；重试 resume 不会重复入账（沿用 ALREADY_IMPORTED 识别）。
// - 租约：同一批次同一时刻只允许一个确认进行（leaseToken / leaseUntil）；账户级互斥仍由账户锁保证。
//
// 对外挂点：invalidateApprovals(accountId, reason) 供 #185（期初更正）、#184（映射 / 资产变化）调用，
// 使旧确认失效，须重新预览并确认；approvalSnapshotOf（heldRows.js）定义「变化」的口径。

const crypto = require('crypto');
const ImportSession = require('../../models/importSession');
const { IMPORT_FORMATS } = require('../../constants/import.constants');
const { businessError, sha256 } = require('./common');
const { validateInput } = require('./input');
const { assertAccountScope, requireImportAccount } = require('./account');
const { computePreview, toPreviewResponse } = require('./preview');
const { commitImport } = require('./confirm');
const { HELD_CODES, approvalSnapshotOf } = require('./heldRows');
const { invalidateApprovals } = require('./approvalInvalidation');
const { downloadPendingCsv } = require('./pendingCsv');
const { openingStampOf } = require('../transaction/accountOpening');

const LEASE_MS = 5 * 60 * 1000;
const MAX_CHUNKS = 50;
const DECISION_KEYS = ['resolutions', 'symbolMap', 'timeZone', 'partial', 'mapping', 'corrections'];

function inputOf(session) {
  return {
    format: session.format,
    file: { name: session.fileName || '', encoding: session.file.encoding, content: session.file.content },
    ...session.input
  };
}

function decisionsOf(input) {
  return Object.fromEntries(DECISION_KEYS.filter(key => input[key] !== undefined).map(key => [key, input[key]]));
}

/** 逐行状态：已入账 / 重复 / 待配对 / 待核对 / 错误 / 可写入（含已确认待写入）。 */
function rowStatusOf(row, approvedKeys) {
  if (row.disposition === 'skip') {
    if (row.code === 'ALREADY_IMPORTED') return 'written';
    if (row.code === 'DUPLICATE_IN_FILE') return 'duplicate';
    return 'skipped';
  }
  if (row.disposition === 'stage') return 'staged';
  if (row.disposition === 'review') return 'needs_review';
  if (row.disposition === 'error') return 'error';
  if (row.disposition === 'add' || row.disposition === 'update') {
    return approvedKeys.has(row.identity) ? 'approved_pending' : 'ready';
  }
  return row.disposition;
}

function heldUpdate(held, preview, resolutions) {
  const next = { ...held };
  for (const row of preview.rows) {
    if (!row.identity) continue;
    if (row.disposition === 'review' && HELD_CODES.includes(row.code)) {
      next[row.identity] = next[row.identity] || { code: row.code, reason: row.reason, rowNumber: row.rowNumber, since: new Date().toISOString() };
    } else if (next[row.identity] && (row.disposition === 'skip' || resolutions[row.rowKey])) {
      // 已入账 / 已跳过 / 用户已给出决议 → 不再保持
      delete next[row.identity];
    }
  }
  return next;
}

function progressOf(session, preview) {
  const approval = session.approval;
  if (!approval) return null;
  const keys = new Set(approval.rows.map(item => item.key));
  const current = preview.rows.filter(row => keys.has(row.identity));
  const pending = current.filter(row => ['add', 'update', 'stage'].includes(row.disposition)).length;
  const needsRecheck = current.filter(row => ['review', 'error'].includes(row.disposition)).length;
  return {
    approvedAt: approval.approvedAt,
    total: approval.total,
    written: Math.max(approval.total - pending - needsRecheck, 0),
    remaining: pending,
    needsRecheck
  };
}

async function loadSession(accountId, sessionId) {
  const [session] = await ImportSession.find({ _id: sessionId, sourceAccountId: accountId }).lean();
  if (!session) throw businessError(404, 'IMPORT_SESSION_NOT_FOUND', '导入批次不存在');
  return session;
}

/** 重算预览并生成视图；刷新持久化的逐行状态快照与「待核对保持」。 */
async function refresh(session, { approval = session.approval || null } = {}) {
  const input = inputOf(session);
  const options = { held: session.held, approval };
  const preview = await computePreview(String(session.sourceAccountId), input, options);
  const approvedKeys = new Set((session.approval?.rows || []).map(item => item.key));
  const held = heldUpdate(session.held || {}, preview, input.resolutions || {});
  const rows = preview.rows.map(row => ({
    identity: row.identity || null,
    rowKey: row.rowKey,
    rowNumber: row.rowNumber,
    status: rowStatusOf(row, approvedKeys),
    code: row.code || null,
    reason: row.reason || null,
    decision: input.resolutions?.[row.rowKey] || null,
    transactionId: row.disposition === 'skip' && row.code === 'ALREADY_IMPORTED' ? (row.matches?.[0]?.id || null) : null
  }));
  const next = { ...session, held, rows };
  await ImportSession.updateOne({ _id: session._id }, { $set: { held, rows } });
  return { session: next, preview, approvedKeys };
}

async function describe(session, preview, approvedKeys) {
  const response = await toPreviewResponse(preview);
  response.rows = response.rows.map((row, index) => ({
    ...row,
    status: rowStatusOf(preview.rows[index], approvedKeys),
    decision: session.input.resolutions?.[row.rowKey] || null
  }));
  const statusCounts = {};
  for (const row of response.rows) statusCounts[row.status] = (statusCounts[row.status] || 0) + 1;
  return {
    sessionId: String(session._id),
    sourceAccountId: String(session.sourceAccountId),
    status: session.status,
    format: session.format,
    fileName: session.fileName || '',
    fileHash: session.fileHash,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    decisions: decisionsOf(session.input),
    heldCount: Object.keys(session.held || {}).length,
    statusCounts,
    progress: progressOf(session, preview),
    approvalInvalidated: session.approvalInvalidated || null,
    lastError: session.lastError || null,
    preview: response
  };
}

async function createSession(accountId, input) {
  const format = validateInput(input);
  assertAccountScope(input, accountId);
  const account = await requireImportAccount(accountId);
  if (!IMPORT_FORMATS.includes(format)) throw businessError(400, 'UNSUPPORTED_FORMAT', 'unsupported format');
  const file = input.file;
  if (!file || typeof file.content !== 'string') throw businessError(400, 'INVALID_IMPORT_FILE', 'file.content must be a string');
  // 同账户其他未结束批次里仍待核对的行，同样不因重传而改判
  const siblings = await ImportSession.find({ sourceAccountId: account._id, status: 'open' }).lean();
  const held = Object.assign({}, ...siblings.map(item => item.held || {}));
  const draft = {
    sourceAccountId: String(account._id),
    format,
    fileName: file.name === undefined ? '' : String(file.name).slice(0, 255),
    fileHash: sha256(file.content),
    file: { encoding: file.encoding || 'text', content: file.content },
    input: decisionsOf(input),
    status: 'open',
    held,
    approval: null,
    rows: []
  };
  // 先预览校验输入（文件为空 / 超限 / 解析失败时不落库）
  await computePreview(accountId, inputOf(draft), { held });
  const [created] = await ImportSession.create([draft]);
  const session = (created.toObject ? created.toObject() : created);
  const view = await refresh(session);
  return describe(view.session, view.preview, view.approvedKeys);
}

async function listSessions(accountId) {
  await requireImportAccount(accountId);
  const sessions = await ImportSession.find({ sourceAccountId: accountId, status: { $ne: 'closed' } }).sort({ updatedAt: -1 }).lean();
  return sessions.map(item => ({
    sessionId: String(item._id),
    status: item.status,
    format: item.format,
    fileName: item.fileName || '',
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    rowCount: (item.rows || []).length,
    heldCount: Object.keys(item.held || {}).length,
    approved: Boolean(item.approval),
    approvalTotal: item.approval?.total ?? null
  }));
}

async function getSession(accountId, sessionId) {
  const session = await loadSession(accountId, sessionId);
  const view = await refresh(session);
  return describe(view.session, view.preview, view.approvedKeys);
}

/** #194：从持久化批次导出待处理 CSV（原文件、决议与「待核对保持」都取自批次，客户端不必再持有文件）。 */
async function downloadSessionPendingCsv(accountId, sessionId) {
  const session = await loadSession(accountId, sessionId);
  return downloadPendingCsv(accountId, inputOf(session), { held: session.held, approval: session.approval || null });
}

/** 保存决议 / 映射 / 时区。决议变化使既有确认失效（须重新预览并确认），已入账的行不受影响。 */
async function saveDecisions(accountId, sessionId, patch) {
  const session = await loadSession(accountId, sessionId);
  if (session.status === 'closed') throw businessError(409, 'IMPORT_SESSION_CLOSED', '导入批次已关闭');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw businessError(400, 'INVALID_BODY', 'request body must be an object');
  const input = { ...session.input };
  for (const key of DECISION_KEYS) if (patch[key] !== undefined) input[key] = patch[key];
  validateInput({ format: session.format, ...input });
  await computePreview(accountId, inputOf({ ...session, input }), { held: session.held });
  await ImportSession.updateOne({ _id: session._id }, { $set: { input, approval: null, lastError: null } });
  return getSession(accountId, sessionId);
}

async function closeSession(accountId, sessionId) {
  const session = await loadSession(accountId, sessionId);
  await ImportSession.updateOne({ _id: session._id }, { $set: { status: 'closed', approval: null, leaseToken: null, leaseUntil: null } });
  return { sessionId: String(session._id), status: 'closed' };
}

async function acquireLease(session) {
  const token = crypto.randomUUID();
  const until = new Date(Date.now() + LEASE_MS);
  const set = { $set: { leaseToken: token, leaseUntil: until } };
  let result = await ImportSession.updateOne({ _id: session._id, leaseToken: null }, set);
  if (!result.matchedCount) result = await ImportSession.updateOne({ _id: session._id, leaseUntil: { $lt: new Date() } }, set);
  if (!result.matchedCount) throw businessError(409, 'IMPORT_SESSION_BUSY', '该导入批次正在确认写入，请稍后查看进度或重试');
  return token;
}

const releaseLease = (session, token) => ImportSession.updateOne(
  { _id: session._id, leaseToken: token }, { $set: { leaseToken: null, leaseUntil: null } }
);

/**
 * 确认并分批写入。带 previewToken / ledgerFingerprint：核对用户确认的预览并记录确认范围；
 * 不带：从已有确认范围继续写入剩余部分（重试 / 重新打开页面后续办）。
 */
async function commitSession(accountId, sessionId, body = {}) {
  const session = await loadSession(accountId, sessionId);
  if (session.status !== 'open') throw businessError(409, 'IMPORT_SESSION_CLOSED', '导入批次已结束或关闭');
  const resuming = body.previewToken === undefined && body.ledgerFingerprint === undefined;
  if (resuming && !session.approval) {
    throw businessError(400, 'PREVIEW_REQUIRED', '尚无已确认的预览：请先查看预览并带 previewToken、ledgerFingerprint 确认');
  }
  // 续办不带预览指纹（账本在逐批写入中本就会变），改核对确认时记录的期初印记：期初被录入 / 更正 / 取代后，旧确认不得继续写入
  if (resuming && (session.approval.openingStamp ?? null) !== (openingStampOf(await requireImportAccount(accountId)) ?? null)) {
    await invalidateApprovals(accountId, 'opening-changed-since-approval');
    throw businessError(409, 'PREVIEW_STALE', '确认之后账户期初已变化，请重新预览并确认', { reason: 'OPENING_CHANGED' });
  }
  const token = await acquireLease(session);
  const written = { added: 0, updated: 0, staged: 0, chunks: 0 };
  let interrupted = null;
  try {
    let current = session;
    if (!resuming) {
      const view = await refresh(session);
      if (view.preview.previewToken !== body.previewToken) {
        throw businessError(409, 'PREVIEW_STALE', '导入内容或决议与预览不一致，请重新预览并确认', { reason: 'INPUT_CHANGED' });
      }
      if (view.preview.ledgerFingerprint !== body.ledgerFingerprint) {
        throw businessError(409, 'PREVIEW_STALE', '预览后账本已变化，请重新预览并确认', { reason: 'LEDGER_CHANGED' });
      }
      const planned = view.preview.rows.filter(row => ['add', 'update', 'stage'].includes(row.disposition) && row.identity);
      const approval = {
        previewToken: body.previewToken,
        approvedAt: new Date().toISOString(),
        // 未提供（报表账号已与账户匹配）时不写入字段：真实库会把 undefined 存成 null，续办再被当作「另一个账户」
        ...(body.confirmedAccountId ? { confirmedAccountId: body.confirmedAccountId } : {}),
        openingStamp: openingStampOf(view.preview.account) ?? null,
        total: view.preview.batches.reduce((sum, batch) => sum + batch.count, 0),
        rows: planned.map(approvalSnapshotOf)
      };
      current = { ...view.session, approval };
      await ImportSession.updateOne({ _id: session._id }, { $set: { approval, approvalInvalidated: null, lastError: null } });
    }
    for (let chunk = 0; chunk < MAX_CHUNKS; chunk += 1) {
      const options = { held: current.held, approval: current.approval };
      const preview = await computePreview(accountId, inputOf(current), options);
      if (!preview.batches.length) break;
      let result;
      try {
        result = await commitImport(accountId, {
          ...inputOf(current),
          previewToken: preview.previewToken,
          ledgerFingerprint: preview.ledgerFingerprint,
          ...(current.approval.confirmedAccountId ? { confirmedAccountId: current.approval.confirmedAccountId } : {})
        }, options);
      } catch (error) {
        // 已写入过的批次：保留进度、返回中断原因，重试即可续办；一批都未写入则按原错误响应
        await ImportSession.updateOne({ _id: session._id }, { $set: { lastError: { code: error.code || 'WRITE_FAILED', message: error.message, at: new Date().toISOString() } } });
        if (!written.chunks) throw error;
        interrupted = { code: error.code || 'WRITE_FAILED', message: error.message };
        break;
      }
      written.added += result.added;
      written.updated += result.updated;
      written.staged += result.staged;
      written.chunks += 1;
      if (!result.remainingBatches) break;
    }
  } finally {
    await releaseLease(session, token);
  }
  const latest = await loadSession(accountId, sessionId);
  const view = await refresh(latest);
  const progress = progressOf(view.session, view.preview);
  const finished = progress && !progress.remaining && !view.preview.rows.some(row => ['add', 'update', 'stage', 'review', 'error'].includes(row.disposition));
  if (finished) await ImportSession.updateOne({ _id: session._id }, { $set: { status: 'completed' } });
  const described = await describe({ ...view.session, status: finished ? 'completed' : view.session.status }, view.preview, view.approvedKeys);
  return { ...described, written, interrupted };
}

module.exports = { createSession, listSessions, getSession, saveDecisions, closeSession, commitSession, invalidateApprovals, downloadSessionPendingCsv };
