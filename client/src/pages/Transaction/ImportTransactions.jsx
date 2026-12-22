// src/pages/Transaction/ImportTransactions.jsx
// TASK-119：导入仅在券商账户内发起 —— 路由 /brokerage-accounts/:id/transactions/import，目标账户由路径锁定，
//   页面不提供选择或新建账户；切换账户即换新页面实例，旧预览随之丢弃。报表标识与账户的核对由服务端完成：
//   冲突时指向正确账户，无法核对时由用户勾选确认，资料待补时先去补齐。
// TASK-094：标准 CSV 完整批次预览 + 确认。
//   - 页面只读取文件文本、收集列映射 / 逐行决议，并展示服务端返回的预览与当次结果；
//   - 解析、映射应用、标的派生、匹配、超卖与拆批全部由服务端完成（client 不持有业务规则）；
//   - TASK-096：报表有时间无时区时由用户确认北京 / 多伦多时区；同日顺序影响结果时由用户确认先后（服务端判定）；
//   - TASK-099：证券划转先到的一端「暂存」（服务端保存，不进账本），另一端导入时自动配对并共同确认；
//     承接成本、配对与跨币种依据均由服务端核对，页面只展示并收集决议；
//   - #110：缺失 / 无法识别的标的按服务端分组（instrumentIssues）集中处理，本批手动选择只存于页面 state；
//   - #111：「去添加」在新标签页打开标的添加页（按 createDraft 预填），保存后经 importInstrumentChannel 通知本页，
//     对应组显示「已保存 · 待重新预览」；本页文件、设置与选择保持不动，重新预览由用户统一发起；
//   - 任何输入变化都使预览失效，必须重新预览后才能确认；服务端检测到账本变化时同样要求重新预览。
//   - #112：标题行操作组（重新预览 / 确认导入 / 取消导入，提交后「查看账户流水」）。「确认导入」只认最新一次成功预览：
//     选择或添加标的后、重新预览进行中或失败时均不可提交；失败可重试，文件、设置与本批选择保留。
//     「返回账户」随时可用。
// #194：预览一律创建服务端持久化批次（#183）：原文件只上传一次，之后重开、决议、确认、下载待处理 CSV、
//   回传修正都按批次号（URL ?session=<id>）。确认由服务端按每批 500 条写入并保存进度；关页或中断后从账户的
//   「历史批次」重新打开，已入账行、余项与分批进度均取自服务端重算的批次视图，页面不自己推断。
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { Upload, Download, RefreshCw, ExternalLink, X } from 'lucide-react';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { ROUTES } from '../../constants/routes';
import { getApiErrorMessage } from '../../services/api.client';
import { subscribeInstrumentSaved } from '../../utils/importInstrumentChannel';
import { createRandomId } from '../../utils/randomId';
import { useBrokerageAccount } from '../../hooks/useBrokerageAccounts';
import { brokerLabel, isProfilePending, maskedAccountNumber, missingFieldsText, portfolioText } from '../../utils/brokerageAccountDisplay';
import { downloadImportTemplate } from '../../services/transactionImport.service';
import {
  useCloseImportSession,
  useCommitImportSession,
  useCreateImportSession,
  useImportFormat,
  useImportSessions,
  useOpenImportSession,
  useSaveImportDecisions,
  useSaveSymbolMapping,
  useSessionPendingCsv,
} from '../../hooks/useTransactionImport';
import {
  ROW_STATUS_LABELS, ROW_STATUS_STYLES, SESSION_STATUS_LABELS, STATUS_COUNT_ORDER,
  decisionsPatchOf, describeCommit, effectiveBatchFormat, hydrateFromSession, invalidationReasonText, mappingPayloadOf, mappingSourceText, progressOf,
} from '../../utils/importSession';
import ImportMatchResolution from './ImportMatchResolution';
import ImportInstrumentIssues from './ImportInstrumentIssues';
import VerifiedSymbolMappings from './VerifiedSymbolMappings';
import { useInstrumentSelections } from '../../hooks/useInstrumentSelections';
import StagedTransfers from '../../components/brokerageAccount/StagedTransfers';
import { DataTable } from '../../components/DataTable';
import { ErrorState, LoadingState } from '../../components/DataState';
import { formatShareChange, formatSplitRatio } from '../../utils/splitDisplay';
import ImportTransferResolution from './ImportTransferResolution';
import { Banner, Button, Card, Input, Segmented, Select } from '../../components/ui';

const DISPOSITION_LABELS = {
  add: '新增', update: '更新', skip: '跳过', review: '待核对', error: '错误', deferred: '下一批',
  stage: '暂存待配对',
};
const DISPOSITION_STYLES = {
  add: 'text-emerald-700', update: 'text-blue-700', skip: 'text-gray-500', stage: 'text-indigo-700',
  review: 'text-amber-700', error: 'text-red-700', deferred: 'text-gray-500',
};
// 交互稿面板标题与表单字段标签（标签在上、控件在下）
const PANEL_TITLE = 'text-[17px] font-bold text-gray-900';
const FIELD_LABEL = 'grid gap-1 text-sm font-semibold text-gray-800';
// 批次概要的处置计数：服务端 counts 的全部处置（IMPORT_DISPOSITIONS），为 0 也显示
const PREVIEW_COUNT_KEYS = ['add', 'update', 'stage', 'skip', 'review', 'error'];

// 批次概要状态句：始终给出各处置的预计结果；有错误或待核对时先说明，并提示处理后重新预览
function describeBatch(counts) {
  const planned = `预计新增 ${counts.add ?? 0} 行、更新 ${counts.update ?? 0} 行、暂存待配对 ${counts.stage ?? 0} 行、跳过 ${counts.skip ?? 0} 行`;
  const pending = [
    counts.error ? `${counts.error} 行存在错误` : null,
    counts.review ? `${counts.review} 行待核对` : null,
  ].filter(Boolean);
  if (!pending.length) return `${planned}。请核对后确认导入。`;
  return `${pending.join('，')}；${planned}（不含待处理行）。可直接确认可入账的行，待处理行保留在本批次。`;
}

// 导入格式的取值、哪些格式按二进制（base64）上传、可选时区都以服务端 GET /transactions/import/format 为准
// （formats / binaryFormats / timeZoneChoices，代码审查 T4）；这里只有展示名；有原格式的券商默认选中其原格式。
// 原格式（非 standard）由服务端自带列识别，不做列映射。
const IMPORT_FORMAT_LABELS = {
  standard: { label: '标准 CSV' },
  wealthsimple: { label: 'Wealthsimple 原格式 CSV' },
  questrade: { label: 'Questrade 原格式 XLSX' },
};

// 文件统一按字节读取：文本格式解码为 UTF-8 文本（TextDecoder 去 BOM），二进制格式（XLSX）以 base64 上传
function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
const FEE_SOURCE_LABELS = { derived: '推算', user: '补填', confirmed_zero: '确认为 0', unknown: '未知' };
const TIME_ZONE_LABELS = {
  'America/Toronto': '多伦多（America/Toronto）',
  'Asia/Shanghai': '北京（Asia/Shanghai）',
};
const PAIR_SOURCE_LABELS = { explicit: '按组号配对', user: '已指定配对', suggested: '建议配对（确认导入即采纳）' };

const ORDER_LABELS = {
  cross_report: { before: '在已有流水之前', after: '在已有流水之后' },
  mixed_precision: { before: '在带时刻成交之前', after: '在带时刻成交之后' },
};

// 预览金额 / 份额：只做显示取整（不参与计算）；缺值显示「—」
function formatAmount(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return String(Number(Number(value).toFixed(6)));
}

function formatTradeTime(c) {
  if (!c) return '—';
  // 时区未确认：只显示报表原始日期时间，不猜换算后的时刻
  if (!c.date) return `${c.localDate || ''} ${c.localTime || ''}（时区待确认）`.trim();
  return formatDate(c.date, c.dateKind);
}

function formatDate(value, kind) {
  if (!value) return '—';
  const text = String(value);
  return kind === 'datetime' ? text.replace('T', ' ').slice(0, 19) + ' UTC' : text.slice(0, 10);
}

function saveText(fileName, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

/** 预览 / 确认失败的提示；报表属于其他账户时给出前往该账户导入页的入口（服务端 details.accounts）。 */
function ImportError({ error }) {
  const accounts = error.accounts || [];
  return (
    <Banner tone="danger">
      <p>{error.text}</p>
      {accounts.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {accounts.map(item => (
            <Button key={item.id} size="sm" to={ROUTES.BROKERAGE_ACCOUNT_TX_IMPORT(item.id)}>
              前往「{item.alias}」（{maskedAccountNumber(item)}）导入
            </Button>
          ))}
        </div>
      )}
      {error.code === 'SOURCE_ACCOUNT_MISMATCH' && accounts.length === 0 && (
        <Button size="sm" variant="link" to={ROUTES.BROKERAGE_ACCOUNT_LIST} className="mt-2">查看全部券商账户</Button>
      )}
    </Banner>
  );
}

/** #194：账户下未关闭的导入批次。服务端返回的批次摘要原样展示；打开后由页面重算批次视图。 */
function ImportSessionHistory({ sessions, loading, error, currentId, busy, onOpen, onClose }) {
  if (loading || (!error && sessions.length === 0)) return null;
  return (
    <Card bodyClassName="space-y-3">
      <div>
        <h3 className={PANEL_TITLE}>历史批次</h3>
        <p className="mt-0.5 text-sm text-gray-500">关闭页面或写入中断后，从这里重新打开同一批次，原文件无需重新上传。</p>
      </div>
      {error && <Banner tone="warning">历史批次加载失败：{getApiErrorMessage(error, '请稍后重试')}</Banner>}
      {sessions.length > 0 && (
        <DataTable
          variant="plain"
          density="compact"
          label="历史导入批次"
          rows={sessions}
          rowKey="sessionId"
          rowTone={item => (item.sessionId === currentId ? 'warn' : null)}
          columns={[
            { key: 'fileName', title: '原文件', render: item => item.fileName || '—' },
            { key: 'status', title: '状态', nowrap: true, render: item => SESSION_STATUS_LABELS[item.status] || item.status },
            { key: 'rowCount', title: '行数', align: 'right', render: item => item.rowCount },
            { key: 'heldCount', title: '待核对保持', align: 'right', render: item => item.heldCount },
            {
              key: 'approved',
              title: '确认',
              nowrap: true,
              render: item => (item.approved ? `已确认 ${item.approvalTotal ?? ''} 条` : '未确认'),
            },
            { key: 'updatedAt', title: '更新时间', nowrap: true, render: item => String(item.updatedAt || '').replace('T', ' ').slice(0, 16) },
            {
              key: 'actions',
              title: '操作',
              nowrap: true,
              render: item => (
                <span className="flex gap-2">
                  <Button size="sm" disabled={busy || item.sessionId === currentId} onClick={() => onOpen(item.sessionId)}>
                    {item.sessionId === currentId ? '当前批次' : '打开'}
                  </Button>
                  <Button size="sm" variant="link" disabled={busy} onClick={() => onClose(item.sessionId)}>关闭</Button>
                </span>
              ),
            },
          ]}
        />
      )}
    </Card>
  );
}

export default function ImportTransactions() {
  const { id } = useParams();
  const { data: account, error } = useBrokerageAccount(id);
  useBreadcrumbLabel(account?.alias);

  // 后台刷新失败时仍有旧数据：不能卸载正在处理的批次
  if (!account) return error ? <ErrorState>{getApiErrorMessage(error, '加载券商账户失败')}</ErrorState> : <LoadingState />;
  if (isProfilePending(account)) {
    return (
      <Banner tone="warning" title={`资料待补：${missingFieldsText(account)}`}
        action={<Button size="sm" to={ROUTES.BROKERAGE_ACCOUNT_EDIT(id)}>补齐资料</Button>}>
        「{account.alias}」补齐资料后才能导入流水。
      </Banner>
    );
  }
  return <AccountImport key={account.id} account={account} />;
}

function AccountImport({ account }) {
  const navigate = useNavigate();

  const { data: format = null } = useImportFormat();
  const [importFormat, setImportFormat] = useState(IMPORT_FORMAT_LABELS[account.broker] ? account.broker : 'standard');
  // 报表没有可核对的账户标识时，用户确认它属于当前账户
  const [accountConfirmed, setAccountConfirmed] = useState(false);
  const [timeZone, setTimeZone] = useState('');
  const [file, setFile] = useState(null);
  const [mapping, setMapping] = useState(null);
  const [resolutions, setResolutions] = useState({});
  // #170：上传的修正 CSV（{ name, text }）；可选；存在时预览与确认都带上它，剩余待处理行留在原批次
  const [corrections, setCorrections] = useState(null);
  // TASK-102 / #110 / #111：本批标的选择与「已保存 · 待重新预览」标记（只存于页面 state，见 hook 注释）
  const instruments = useInstrumentSelections();
  const { symbolMap, markSaved } = instruments;
  // #111：本页实例标识（区分多个导入页）
  // 区分同时打开的多个导入页
  const [importRunId] = useState(createRandomId);
  const [addNotice, setAddNotice] = useState(null);
  const [rowFilter, setRowFilter] = useState('all');
  const [preview, setPreview] = useState(null);
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(false);
  // { text, code?, accounts? }
  const [error, setError] = useState(null);
  // #194：持久化批次。sessionId 来自 URL ?session=；sessionView 是服务端最近一次返回的批次视图（进度、逐行状态）
  const [searchParams, setSearchParams] = useSearchParams();
  const sessionId = searchParams.get('session');
  const [sessionView, setSessionView] = useState(null);
  const [commitReport, setCommitReport] = useState(null);
  // 当前页面已加载 / 创建的批次号，用来区分「自己刚创建」与「用户从历史批次打开另一个」
  const loadedSessionRef = useRef(null);
  // 有未保存到批次的决议变化时，重新预览先 PUT decisions（会使既有确认失效）；否则只重算
  const decisionsDirtyRef = useRef(false);
  const sessionsQuery = useImportSessions(account.id);
  const createSession = useCreateImportSession(account.id);
  const openSession = useOpenImportSession(account.id);
  const saveDecisions = useSaveImportDecisions(account.id);
  const closeSession = useCloseImportSession(account.id);
  const saveMapping = useSaveSymbolMapping(account.id);
  // #195：本页刚保存的已核实映射（键 → { assetSymbol, text }），用于回显
  const [savedMappings, setSavedMappings] = useState({});
  // 输入修订号：任何使预览失效的变化（输入、选择、添加页保存通知）都递增。预览请求记下发起时的修订号，
  // 只有发起后没有新变化的那次预览才能清除失效与「待重新预览」标记；previewSeq 让过期的响应直接作废。
  const revisionRef = useRef(0);
  const previewSeqRef = useRef(0);
  const correctionInputRef = useRef(null);
  const commitMutation = useCommitImportSession(account.id);
  const pendingCsvMutation = useSessionPendingCsv(account.id);

  // #111：接收添加页的保存通知；只更新展示，是否匹配以重新预览时服务端判定为准
  useEffect(() => subscribeInstrumentSaved(importRunId, (message) => {
    revisionRef.current += 1;
    markSaved(message, revisionRef.current);
    // #112：目录已变化，先前预览不能再用于提交（无预览时 stale 无影响；成功预览会清除）
    setStale(true);
    setAddNotice({ tone: 'success', text: `已保存 ${message.symbol}。可以继续添加其他标的，或点击「重新预览」。` });
  }), [importRunId, markSaved]);

  // 任一输入变化 → 预览失效（必须重新预览才能确认）
  const invalidate = () => { revisionRef.current += 1; decisionsDirtyRef.current = true; if (preview) setStale(true); };

  const showError = (err, fallback, suffix = '') => setError({
    text: `${getApiErrorMessage(err, fallback)}${suffix}`, code: err.code, accounts: err.response?.data?.details?.accounts,
  });

  // #220：已有批次时，映射的保存 / 读取 / 复用一律使用服务端批次格式；取不到时为 null，映射操作暂停
  const batchFormat = effectiveBatchFormat({ sessionId, sessionView, selectedFormat: importFormat });
  const formatOptions = (format?.formats || ['standard'])
    .map(value => ({ value, label: IMPORT_FORMAT_LABELS[value]?.label || value }));
  const isBinaryFormat = (format?.binaryFormats || []).includes(importFormat);
  const timeZoneOptions = [
    { value: '', label: '未确认（报表时间带时区时无需选择）' },
    ...(format?.timeZoneChoices || []).map(value => ({ value, label: TIME_ZONE_LABELS[value] || value })),
  ];

  const buildPayload = (overrides = {}) => ({
    format: importFormat,
    file: file && (isBinaryFormat
      ? { name: file.name, encoding: 'base64', content: file.base64 }
      : { name: file.name, encoding: 'text', content: file.text }),
    ...(Object.keys(symbolMap).length ? { symbolMap } : {}),
    ...(mapping ? { mapping } : {}),
    ...(timeZone ? { timeZone } : {}),
    resolutions,
    // #172：预览与确认一律部分确认（原 XLSX 与修正 CSV 同一口径）；previewToken 含 partial，两次请求须一致
    partial: true,
    ...(corrections ? { corrections: { name: corrections.name, encoding: 'text', content: corrections.text } } : {}),
    ...overrides,
  });

  // 脱离当前批次：清掉批次号与视图；原批次保留在服务端
  const detachSession = () => {
    loadedSessionRef.current = null;
    decisionsDirtyRef.current = false;
    setSessionView(null);
    setCommitReport(null);
    setSearchParams({}, { replace: true });
  };

  const resetSelections = () => {
    instruments.reset();
    setAddNotice(null);
  };

  const handleFile = (event) => {
    const picked = event.target.files?.[0];
    if (!picked) return;
    const reader = new FileReader();
    reader.onload = () => {
      const bytes = new Uint8Array(reader.result || new ArrayBuffer(0));
      revisionRef.current += 1;
      previewSeqRef.current += 1; // 换文件：进行中的预览结果作废
      detachSession(); // 新文件 = 新批次（旧批次仍在历史批次中，可再打开）
      setFile({ name: picked.name, text: new TextDecoder('utf-8').decode(bytes), base64: toBase64(bytes) });
      resetSelections();
      setMapping(null);
      setAccountConfirmed(false);
      setResolutions({});
      setCorrections(null);
      setPreview(null);
      setStale(false);
      setError(null);
      setLoading(false);
    };
    reader.readAsArrayBuffer(picked);
  };

  // 把批次视图装入页面：预览、进度与逐行状态都以服务端返回为准
  const adoptView = (view, startRevision) => {
    setSessionView(view);
    setPreview(view.preview);
    setMapping(view.preview.mapping);
    instruments.applyPreview(view.preview, view.decisions?.symbolMap, startRevision);
  };

  // 重新打开批次：恢复决议与格式；原文件不回传，只显示文件名
  const loadSession = async (targetId) => {
    loadedSessionRef.current = targetId;
    setLoading(true);
    setError(null);
    setCommitReport(null);
    setPreview(null);
    setFile(null);
    const seq = ++previewSeqRef.current;
    try {
      const view = await openSession.mutateAsync(targetId);
      if (seq !== previewSeqRef.current) return;
      const restored = hydrateFromSession(view);
      setImportFormat(restored.format);
      setResolutions(restored.resolutions);
      setTimeZone(restored.timeZone);
      setCorrections(restored.corrections);
      setAccountConfirmed(false);
      instruments.reset();
      for (const [key, symbol] of Object.entries(restored.symbolMap)) instruments.select(key, { symbol });
      decisionsDirtyRef.current = false;
      adoptView(view, revisionRef.current);
      setStale(false);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      loadedSessionRef.current = null;
      setSessionView(null);
      showError(err, '打开导入批次失败');
    } finally {
      if (seq === previewSeqRef.current) setLoading(false);
    }
  };

  // 从历史批次打开：URL 的批次号变化且不是本页刚创建的 → 加载
  useEffect(() => {
    if (sessionId && sessionId !== loadedSessionRef.current) loadSession(sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const runPreview = async (overrides) => {
    if (!file && !sessionId) { setError({ text: '请先选择报表文件' }); return; }
    setLoading(true);
    setError(null);
    // #112：重新预览一开始旧预览即失效；失败时保持失效（不可提交），成功才恢复
    if (preview) setStale(true);
    const startRevision = revisionRef.current;
    const seq = ++previewSeqRef.current;
    try {
      let view;
      if (!sessionId) {
        // 首次预览：上传原文件并创建批次（之后不再上传文件）
        view = await createSession.mutateAsync(buildPayload(overrides));
        loadedSessionRef.current = view.sessionId;
        setSearchParams({ session: view.sessionId }, { replace: true });
      } else if (decisionsDirtyRef.current || overrides) {
        view = await saveDecisions.mutateAsync({
          sessionId,
          decisions: decisionsPatchOf({ resolutions, symbolMap, timeZone, mapping, corrections, ...overrides }),
        });
      } else {
        view = await openSession.mutateAsync(sessionId);
      }
      if (seq !== previewSeqRef.current) return; // 已有更新的预览请求或已换文件
      const changedSince = revisionRef.current !== startRevision;
      decisionsDirtyRef.current = changedSince;
      adoptView(view, startRevision);
      if (!changedSince) setAddNotice(null);
      setStale(changedSince);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      // 报表不属于当前账户：重试无用，只保留服务端给出的去向
      showError(err, '预览失败', err.code === 'SOURCE_ACCOUNT_MISMATCH' ? '' : `。原文件、设置和已选匹配均已保留，可点击「${preview ? '重新预览' : '生成预览'}」重试。`);
    } finally {
      if (seq === previewSeqRef.current) setLoading(false);
    }
  };

  // #169 / #194：从批次下载待处理 CSV。数据行由服务端按批次的原文件与决议重算；文件在 Excel 中补填后可经标准 CSV 入口预览
  const handleDownloadPending = async () => {
    setError(null);
    try {
      saveText('portomind-pending-transactions.csv', await pendingCsvMutation.mutateAsync(sessionId));
    } catch (err) {
      showError(err, '下载待处理 CSV 失败');
    }
  };

  // #170：上传修正 CSV 回本批次并立即重新预览；修正内容只经服务端按来源标识对应原报表行
  const handleCorrectionFile = (event) => {
    const picked = event.target.files?.[0];
    event.target.value = '';
    if (!picked) return;
    const reader = new FileReader();
    reader.onload = () => {
      const next = { name: picked.name, text: new TextDecoder('utf-8').decode(new Uint8Array(reader.result || new ArrayBuffer(0))) };
      revisionRef.current += 1;
      setCorrections(next);
      // 修正文件随批次决议保存：服务端按 source_ref 对应原报表行，只确认选中行，未修余项留在原批次
      runPreview({ corrections: next });
    };
    reader.readAsArrayBuffer(picked);
  };

  const removeCorrections = () => {
    setCorrections(null);
    invalidate();
  };

  // #194：关闭批次（不影响已入账流水）。关闭当前批次后回到空白导入页
  const handleCloseSession = async (targetId) => {
    try {
      await closeSession.mutateAsync(targetId);
      if (targetId === sessionId) {
        previewSeqRef.current += 1;
        detachSession();
        setPreview(null); setStale(false); setFile(null); setLoading(false);
      }
    } catch (err) {
      showError(err, '关闭批次失败');
    }
  };

  const startNewImport = () => {
    previewSeqRef.current += 1;
    detachSession();
    setPreview(null); setStale(false); setFile(null); setError(null); setLoading(false);
    setCorrections(null); setResolutions({}); setMapping(null); setAccountConfirmed(false);
    resetSelections();
  };

  // 确认（带预览指纹）或续办（空 body，按服务端已记录的确认范围）。服务端分批写入并保存进度；
  // 写入若干批后中断也返回 201（interrupted），已写入行不会重复。
  const runCommit = async (body) => {
    setLoading(true);
    setError(null);
    const startRevision = revisionRef.current;
    try {
      const view = await commitMutation.mutateAsync({ sessionId, body });
      adoptView(view, startRevision);
      setCommitReport({ text: describeCommit(view), interrupted: view.interrupted });
      setStale(false);
      decisionsDirtyRef.current = false;
    } catch (err) {
      if (['PREVIEW_STALE', 'IMPORT_IN_PROGRESS', 'PREVIEW_REQUIRED'].includes(err.code)) setStale(true);
      showError(err, '导入失败');
    } finally {
      setLoading(false);
    }
  };

  const handleCommit = () => {
    if (!canCommit) return;
    return runCommit({
      previewToken: preview.previewToken,
      ledgerFingerprint: preview.ledgerFingerprint,
      ...(preview.accountCheck.requiresConfirmation ? { confirmedAccountId: account.id } : {}),
    });
  };

  const handleResume = () => runCommit({});

  const changeMapping = (columnIndex, key) => {
    const next = { ...(mapping || {}) };
    for (const [index, target] of Object.entries(next)) if (target === key) delete next[index];
    if (key) next[columnIndex] = key; else delete next[columnIndex];
    setMapping(next);
    invalidate();
  };

  // 同日顺序决议作用于同组全部行（服务端要求同组决议一致）
  const setOrderResolution = (rowKeys, order) => {
    setResolutions(current => {
      const next = { ...current };
      for (const key of rowKeys) next[key] = { order };
      return next;
    });
    invalidate();
  };

  const setResolution = (rowKey, value) => {
    setResolutions(current => {
      const next = { ...current };
      if (value) next[rowKey] = value; else delete next[rowKey];
      return next;
    });
    invalidate();
  };

  // #195：映射保存 / 删除会使同券商未结束批次的确认失效（服务端）。刷新批次视图以显示失效提示，并要求重新预览。
  const afterMappingChange = async (notice) => {
    invalidate();
    setAddNotice({ tone: 'warning', text: notice });
    if (sessionId) {
      try { setSessionView(await openSession.mutateAsync(sessionId)); } catch { /* 批次视图稍后重新预览时刷新 */ }
    }
  };

  const handleSaveMapping = async (group, form) => {
    if (!batchFormat) throw new Error('尚未取得批次的报表格式，已暂停保存映射。请重新打开批次后再试。');
    const payload = mappingPayloadOf({ format: batchFormat, key: group.key, ...form });
    const saved = await saveMapping.mutateAsync(payload).catch((err) => { throw new Error(getApiErrorMessage(err, '保存映射失败')); });
    setSavedMappings(current => ({ ...current, [group.key]: { assetSymbol: saved.assetSymbol, text: `${group.key} → ${saved.assetSymbol}` } }));
    await afterMappingChange(`已保存映射 ${group.key} → ${saved.assetSymbol}。此前的确认已失效，请点击「重新预览」重新核对受影响的行。`);
  };

  // #110：为一组报表标的选择已有标的（候选或搜索结果）；asset 为 null 表示清除选择
  const selectInstrument = (key, asset) => {
    instruments.select(key, asset);
    invalidate();
  };

  // #111：在新标签页打开标的添加页，按服务端 createDraft 预填；本页 state 不变
  const openAddInstrument = (group) => {
    const url = ROUTES.ASSET_NEW({
      ...group.createDraft,
      from: 'import',
      run: importRunId,
      key: group.key,
      rows: group.rowNumbers.join('、'),
    });
    const tab = window.open(url, '_blank');
    if (!tab) {
      setAddNotice({ tone: 'warning', text: '浏览器未打开新标签页，请允许弹出窗口后重试。' });
      return;
    }
    tab.opener = null; // 回传走 importInstrumentChannel，不需要 opener
  };

  const renderMissingAction = (group) => {
    const saved = instruments.savedInstruments[group.key];
    return (
      <>
        {group.createDraft && (
          <Button size="sm" variant={saved ? 'link' : 'primary'} disabled={loading}
            icon={<ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />}
            aria-label={`去添加 ${group.rawSymbol}（新标签页）`}
            onClick={() => openAddInstrument(group)}>
            {saved ? '重新打开添加页' : `去添加 ${group.rawSymbol}`}
          </Button>
        )}
      </>
    );
  };

  const columnOptions = format?.columns || [];
  const needsAccountConfirm = Boolean(preview?.accountCheck.requiresConfirmation && !accountConfirmed);
  const canCommit = Boolean(preview && !stale && !preview.blocking && !needsAccountConfirm && !loading);
  // #112：回到券商账户。提交前即「取消导入」：结束本批（不写账本），已保存到标的管理的标的不受影响
  const goToAccount = () => navigate(ROUTES.BROKERAGE_ACCOUNT_DETAIL(account.id));
  const commitHint = !preview ? null
    : loading ? '处理中…'
      : stale ? '预览已失效，请先重新预览'
        : preview.blocking ? (preview.writeCount === 0 && (preview.counts.error || preview.counts.review) && !preview.blockingReasons.some(item => item.code !== 'ROW_ERRORS' && item.code !== 'UNRESOLVED_REVIEW' && item.code !== 'NOTHING_TO_IMPORT')
          ? '本次可确认 0 笔，没有可入账的流水；请先处理待处理行'
          : '存在阻塞项，暂不可提交')
          : needsAccountConfirm ? '请先确认报表属于当前账户'
            : null;
  const instrumentIssues = preview?.instrumentIssues || [];
  // 已按本批选择匹配成功的组：保留展示，便于核对或改选
  const matchedGroups = instruments.matchedGroupsOf(instrumentIssues);
  // #194：批次进度（服务端 progress；尚未确认时为 null）与已入账行数（逐行状态由服务端给出）
  const progress = progressOf(sessionView);
  const writtenCount = sessionView?.statusCounts?.written || 0;
  const canResume = Boolean(sessionView && sessionView.status === 'open' && progress && progress.remaining > 0 && !sessionView.approvalInvalidated);
  const pendingCount = preview ? (preview.counts.error || 0) + (preview.counts.review || 0) : 0;
  const correctionReport = preview?.corrections || null;
  const rejectedCorrections = (preview?.rows || []).filter(row => row.correction?.status === 'rejected');
  const visibleRows = (preview?.rows || [])
    .filter(row => rowFilter === 'all' || row.disposition === 'error' || row.disposition === 'review');

  // 预览表列定义（TASK-093 导入预览；DataTable 统一表格样式）。前 8 列按交互稿顺序：报表行 → 交易日 → 报表代码 → 匹配标的 → 类型 → 数量 → 单价 → 处置
  const previewColumns = [
    {
      key: 'rowNumber',
      title: '报表行',
      nowrap: true,
      cellTitle: ({ row }) => row.rowNumberKind === 'original' ? '原报表行号' : '上传文件行号',
      render: ({ row }) => (
        <>
          {row.rowNumber}{row.rowNumberKind === 'file' ? '（文件）' : ''}
        </>
      ),
    },
    {
      key: 'tradeTime',
      title: '成交时间',
      nowrap: true,
      render: ({ c }) => (formatTradeTime(c)),
    },
    {
      key: 'reportSymbol',
      title: '报表代码',
      render: ({ c }) => (c?.reportSymbol || '—'),
    },
    {
      key: 'symbol',
      title: '匹配标的',
      render: ({ row, c }) => (row.instrumentKey || !c?.symbol ? <span className="text-gray-500">—</span> : (
        <>
          {c.symbol}
          {mappingSourceText(row) && <div className="text-xs text-blue-700" title={mappingSourceText(row)}>{mappingSourceText(row)}</div>}
        </>
      )),
    },
    {
      key: 'action',
      title: '类型',
      render: ({ c }) => (c ? (TRANSACTION_ACTION_LABELS[c.action] || c.activityType) : '—'),
    },
    {
      key: 'quantity',
      title: '数量',
      align: 'right',
      render: ({ c }) => (c?.action === 'split' ? formatShareChange(c.quantity) : (c?.quantity ?? '—')),
    },
    {
      key: 'price',
      title: '单价',
      align: 'right',
      nowrap: true,
      cellTitle: ({ c }) => c?.cashFxRate ? `报表单价为现金币种，已按报表汇率 ${c.cashFxRate} 换算为资产币种` : undefined,
      render: ({ c }) => (
        <>
          {c?.action === 'split' ? formatSplitRatio(c.splitRatio) : (c?.price ?? '—')}
          {c?.cashFxRate ? <div className="text-xs text-gray-500">汇率 {c.cashFxRate}</div> : null}
        </>
      ),
    },
    {
      key: 'disposition',
      title: '处置',
      nowrap: true,
      render: ({ disposition }) => <span className={DISPOSITION_STYLES[disposition] || ''}>{DISPOSITION_LABELS[disposition] || disposition}</span>,
    },
    {
      key: 'status',
      title: '批次状态',
      nowrap: true,
      cellTitle: ({ row }) => (row.status === 'written' && row.matches?.[0]?.id ? `账本流水 ${row.matches[0].id}` : undefined),
      render: ({ row }) => (row.status
        ? <span className={ROW_STATUS_STYLES[row.status] || ''}>{ROW_STATUS_LABELS[row.status] || row.status}</span>
        : '—'),
    },
    {
      key: 'settlement',
      title: '结算日',
      nowrap: true,
      render: ({ c }) => (
        <>
          {c ? (c.settlementStatus === 'known' ? formatDate(c.settlementDate, 'date') : '未知') : '—'}
        </>
      ),
    },
    {
      key: 'fee',
      title: '佣金',
      align: 'right',
      nowrap: true,
      render: ({ c }) => (
        <>
          {c?.kind === 'cash' ? '—' : (c?.fee ?? '—')}
          {c?.kind !== 'cash' && c?.feeSource && FEE_SOURCE_LABELS[c.feeSource] ? <span className="ml-1 text-xs text-gray-500">({FEE_SOURCE_LABELS[c.feeSource]})</span> : null}
        </>
      ),
    },
    {
      key: 'cashAmount',
      title: '现金净额',
      align: 'right',
      nowrap: true,
      render: ({ c }) => (
        <>
          {c?.cashAmount ?? '—'}
          {c?.cashAmountSource === 'derived' ? <span className="ml-1 text-xs text-gray-500">(推算)</span> : null}
          {c?.cashDifference != null ? <div className="text-xs text-amber-700" title="券商净额与 数量×单价±佣金 的差异（保留券商净额）">差 {c.cashDifference}</div> : null}
        </>
      ),
    },
    {
      key: 'cashCurrency',
      title: '现金币种',
      render: ({ c }) => (c?.cashCurrency || '—'),
    },
    {
      key: 'externalId',
      title: '原成交编号',
      render: ({ c }) => (c?.externalId || '—'),
    },
    {
      key: 'reason',
      title: '原因 / 决议',
      className: 'text-xs',
      render: ({ row, resolution }) => (
        <>
          {row.reason && <div className="text-gray-700">{row.reason}</div>}
          {row.splitEffect && (
            <div className="text-gray-600">
              拆股前 {formatAmount(row.splitEffect.quantityBefore)} 股 @ {formatAmount(row.splitEffect.avgCostBefore)}
              {' → '}拆股后 {formatAmount(row.splitEffect.quantityAfter)} 股 @ {formatAmount(row.splitEffect.avgCostAfter)}
              （总成本 {formatAmount(row.splitEffect.remainingCost)} 不变）
            </div>
          )}
          {row.options.includes('confirmZeroFee') && (
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <Input size="sm" type="number" min="0" step="any" placeholder="补填佣金"
                value={resolution.fee ?? ''} className="w-24"
                onChange={e => setResolution(row.rowKey, e.target.value === '' ? null : { fee: Number(e.target.value) })} />
              <label className="flex items-center gap-1">
                <input type="checkbox" checked={resolution.confirmZeroFee === true}
                  onChange={e => setResolution(row.rowKey, e.target.checked ? { confirmZeroFee: true } : null)} />
                确认按 0
              </label>
            </div>
          )}
          {row.options.includes('order') && row.orderConflict && (
            <div className="mt-1 flex flex-wrap items-center gap-3">
              {['before', 'after'].map(order => (
                <label key={order} className="flex items-center gap-1">
                  <input type="radio" name={`order-${row.rowKey}`} checked={resolution.order === order}
                    onChange={() => setOrderResolution(row.orderConflict.rowKeys, order)} />
                  {ORDER_LABELS[row.orderConflict.kind]?.[order] || order}
                </label>
              ))}
            </div>
          )}
          {row.orderResolved && !row.options.includes('order') && (
            <div className="text-gray-500">已确认顺序：{row.orderResolved === 'before' ? '之前' : '之后'}</div>
          )}
          {/* #110：标的问题在上方「待添加标的 / 待匹配已有标的」按组处理 */}
          {row.instrumentKey && <div className="text-gray-500">见上方标的 {row.candidate?.reportSymbol} 分组</div>}
          {/* TASK-101：换汇两端配对。配对与候选全部由服务端给出，页面只展示并回传用户指定的另一端 */}
          {row.pair && (
            <div className="text-gray-500">
              {PAIR_SOURCE_LABELS[row.pair.source] || '已配对'}：与第 {row.pair.partnerRowNumber} 行共同入账
            </div>
          )}
          {!row.transfer && row.options.includes('pairWith') && (
            <Select size="sm" value={resolution.pairWith || ''} aria-label="指定换汇另一端"
              onChange={e => setResolution(row.rowKey, e.target.value ? { pairWith: e.target.value } : null)}
              className="mt-1">
              <option value="">指定另一端…</option>
              {(row.pairCandidates || []).map(item => (
                <option key={item.rowKey} value={item.rowKey}>
                  第 {item.rowNumber} 行 · {item.date || '—'} · {item.cashAmount ?? '—'} {item.cashCurrency || ''}
                </option>
              ))}
            </Select>
          )}
          {/* TASK-099：证券划转的配对对端、承接成本与决议 */}
          {row.transfer ? (
            <ImportTransferResolution row={row} resolution={resolution}
              onChange={value => setResolution(row.rowKey, value)} />
          ) : (
            <ImportMatchResolution row={row} resolution={resolution}
              onChange={value => setResolution(row.rowKey, value)} />
          )}
        </>
      ),
    },
  ];

  return (
    <div className="max-w-6xl mx-auto space-y-4">
      {/* 交互稿：标题行左侧页面名、右侧批次操作组（#112） */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-bold tracking-tight text-gray-900">导入流水</h2>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="批次操作">
          {commitHint && <span className="text-sm text-amber-800" aria-live="polite">{commitHint}</span>}
          {preview && (
            <Button onClick={() => runPreview()} disabled={loading || (!file && !sessionId)}
              icon={<RefreshCw className="h-4 w-4" aria-hidden="true" />}>
              重新预览
            </Button>
          )}
          {preview && (
            <Button variant="primary" onClick={handleCommit} disabled={!canCommit}
              icon={<Upload className="h-4 w-4" aria-hidden="true" />}>
              {loading ? '处理中…' : '确认导入'}
            </Button>
          )}
          {canResume && (
            <Button variant="primary" onClick={handleResume} disabled={loading || stale}>
              继续写入（剩余 {progress.remaining} 条）
            </Button>
          )}
          {writtenCount > 0 && <Button onClick={goToAccount}>查看账户流水 →</Button>}
          <Button onClick={goToAccount} disabled={commitMutation.isPending}
            icon={<X className="h-4 w-4" aria-hidden="true" />}>
            {sessionId ? '返回账户（批次已保存）' : '返回账户'}
          </Button>
        </div>
      </div>

      {/* #194：账户下的历史批次：关页或中断后从这里重新打开 */}
      <ImportSessionHistory sessions={sessionsQuery.data || []} loading={sessionsQuery.isLoading}
        error={sessionsQuery.error} currentId={sessionId} busy={loading}
        onOpen={id => setSearchParams({ session: id })} onClose={handleCloseSession} />

      {/* 导入报表：券商账户（由路径锁定）、时区、格式与文件 */}
      <Card bodyClassName="space-y-4">
        <h3 className={PANEL_TITLE}>导入报表</h3>
        <div className="grid gap-3 md:grid-cols-2">
          <div className={FIELD_LABEL}>
            导入到券商账户
            <p className="font-normal">
              <strong>{account.alias}</strong> · {brokerLabel(account)} {maskedAccountNumber(account)} · {portfolioText(account)}
            </p>
          </div>
          <label className={FIELD_LABEL}>
            <span>
              报表无时区时按此解读成交时间
              {preview?.requiresTimeZone && <span className="ml-2 font-normal text-amber-700">（需确认）</span>}
            </span>
            <Select block value={timeZone} onChange={e => { setTimeZone(e.target.value); invalidate(); }}>
              {timeZoneOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </label>
        </div>

        {/* 交互稿 .file-fields：格式（定宽）| 文件（自适应）| 下载模板 */}
        <div className="grid items-end gap-3 md:grid-cols-[minmax(0,240px)_minmax(0,1fr)_auto]">
          <label className={FIELD_LABEL}>
            报表格式
            <Select block value={batchFormat || importFormat} disabled={Boolean(sessionId)}
              onChange={e => {
                setImportFormat(e.target.value);
                setAccountConfirmed(false);
                resetSelections();
                setMapping(null);
                setResolutions({});
                invalidate();
              }}>
              {formatOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
            {sessionId && <span className="text-xs text-gray-500">已有批次的格式由服务端记录，不可更改；要换格式请点击「开始新的导入」。</span>}
          </label>
          <label className={FIELD_LABEL}>
            报表文件
            <input type="file" accept={isBinaryFormat ? '.xlsx' : '.csv,text/csv'} onChange={handleFile}
              aria-describedby="import-file-hint"
              className="w-full min-w-0 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-normal" />
          </label>
          <Button
            icon={<Download className="h-4 w-4" aria-hidden="true" />}
            onClick={async () => {
              try { saveText('portomind-transactions-template.csv', await downloadImportTemplate()); }
              catch (err) { showError(err, '模板下载失败'); }
            }}>
            下载标准模板
          </Button>
        </div>
        {!preview && !sessionId && (
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" onClick={() => runPreview()} disabled={loading || !file}
              icon={<RefreshCw className="h-4 w-4" aria-hidden="true" />}>
              {loading ? '生成中…' : '生成预览'}
            </Button>
            {file && <span className="text-sm text-gray-500" aria-live="polite">已选择 {file.name}</span>}
          </div>
        )}
        <p id="import-file-hint" className="text-sm text-gray-500">
          标准 CSV 可上传后手动列映射；Wealthsimple CSV / Questrade XLSX 原格式直接上传。
        </p>
        {error && <ImportError error={error} />}
      </Card>

      <StagedTransfers onDiscarded={invalidate} />

      {preview && (
        <>
          {sessionView && (
            <Card bodyClassName="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className={PANEL_TITLE}>批次进度</h3>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" onClick={startNewImport} disabled={loading}>开始新的导入</Button>
                  <Button size="sm" onClick={() => handleCloseSession(sessionView.sessionId)} disabled={loading}
                    title="关闭批次不影响已入账流水；关闭后不再出现在历史批次">关闭此批次</Button>
                </div>
              </div>
              <p className="text-sm text-gray-600">
                原文件「{sessionView.fileName || '—'}」已保存在批次中，无需重新上传 · 批次状态：{SESSION_STATUS_LABELS[sessionView.status] || sessionView.status}
                {sessionView.heldCount > 0 && ` · 此前待核对且缺少新证据的 ${sessionView.heldCount} 行保持待核对`}
              </p>
              {sessionView.approvalInvalidated && (
                <Banner tone="warning" title="此前的确认已失效">
                  {invalidationReasonText(sessionView.approvalInvalidated.reason)}，旧确认不能继续写入。请重新核对受影响的行，点击「重新预览」后再次「确认导入」。
                </Banner>
              )}
              {commitReport?.text && (
                <Banner tone={commitReport.interrupted ? 'warning' : 'success'} title={commitReport.interrupted ? '写入中断' : '写入完成'}>
                  {commitReport.text}
                </Banner>
              )}
              {!commitReport?.interrupted && sessionView.lastError && progress && progress.remaining > 0 && (
                <Banner tone="warning" title="上次写入未完成">{sessionView.lastError.message}。点击「继续写入」续办，已入账行不会重复。</Banner>
              )}
              {progress ? (
                <div role="status" aria-label="分批写入进度">
                  <div className="h-2 overflow-hidden rounded bg-gray-100" aria-hidden="true">
                    <div className="h-2 bg-emerald-600" style={{ width: `${progress.percent}%` }} />
                  </div>
                  <p className="mt-1.5 text-sm text-gray-800">
                    已写入 <strong className="text-emerald-700">{progress.written}</strong> / {progress.total} 条
                    · 剩余 <strong>{progress.remaining}</strong> 条
                    {progress.needsRecheck > 0 && <span className="text-amber-700"> · {progress.needsRecheck} 条需重新核对</span>}
                  </p>
                </div>
              ) : (
                <p className="text-sm text-gray-500">尚未确认写入。确认后系统按每批 {preview.commitLimit} 条分批写入并保存进度。</p>
              )}
              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8" aria-label="逐行状态">
                {STATUS_COUNT_ORDER.map(key => (
                  <div key={key} className="rounded-md bg-gray-50 px-2.5 py-1.5">
                    <dt className="text-xs text-gray-500">{ROW_STATUS_LABELS[key]}</dt>
                    <dd className={`text-lg font-semibold ${ROW_STATUS_STYLES[key] || ''}`}>{sessionView.statusCounts?.[key] ?? 0}</dd>
                  </div>
                ))}
              </dl>
            </Card>
          )}

          {/* 批次预览：概要句、账户 / 归属 / 文件、各处置计数 */}
          <Card bodyClassName="space-y-4">
            <h3 className={PANEL_TITLE}>批次预览</h3>
            {stale && !loading && (
              <Banner tone="warning">
                输入已变化或账本已更新：当前预览已失效，请点击「重新预览」后再确认。
              </Banner>
            )}
            <p className="-mt-2 text-sm text-gray-500" role="status">
              {describeBatch(preview.counts)}
            </p>
            <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
              <div>
                <dt className="text-gray-500">券商账户</dt>
                <dd className="mt-0.5 break-words font-semibold text-gray-900">
                  {preview.sourceAccount.alias} · {maskedAccountNumber(preview.sourceAccount)}
                </dd>
              </div>
              <div>
                <dt className="text-gray-500">归属组合</dt>
                <dd className="mt-0.5 break-words font-semibold text-gray-900">{portfolioText(preview.sourceAccount)}</dd>
              </div>
              <div>
                <dt className="text-gray-500">报表文件</dt>
                <dd className="mt-0.5 flex items-center gap-2 break-all font-semibold text-gray-900">
                  <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-emerald-800">
                    {(format?.binaryFormats || []).includes(preview.format) ? 'XLSX' : 'CSV'}
                  </span>
                  <span>{preview.fileName || '—'} · {preview.counts.total} 行</span>
                </dd>
              </div>
            </dl>
            <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
              {PREVIEW_COUNT_KEYS.map(key => (
                <div key={key} className="rounded-md bg-gray-50 px-3 py-2">
                  <dt className="text-sm text-gray-500">{DISPOSITION_LABELS[key]}</dt>
                  <dd className={`mt-0.5 text-xl font-semibold leading-snug ${key === 'add' || key === 'update' || key === 'skip' ? 'text-gray-900' : DISPOSITION_STYLES[key]}`}>
                    {preview.counts[key] ?? 0}
                  </dd>
                </div>
              ))}
            </dl>
            {preview.blockingReasons.length > 0 && (
              <ul className="list-disc pl-5 text-sm text-red-700">
                {preview.blockingReasons.map(item => <li key={item.code}>{item.reason}</li>)}
              </ul>
            )}
            {!correctionReport && pendingCount > 0 && (
              <Banner tone="info" title="部分确认">
                <p>
                  本次可确认 {preview.writeCount} 笔，保留待处理 {pendingCount} 笔。
                  {preview.writeCount === 0
                    ? '没有可确认的流水，请先处理待处理行（可下载待处理 CSV，修正后上传）。'
                    : '确认只写入可入账的行，待处理行仍留在本批次，可下载待处理 CSV 修正后再上传，也可重新上传原报表（已入账行自动跳过）。'}
                </p>
              </Banner>
            )}
            {correctionReport && (
              <Banner tone={correctionReport.unmatched.length || rejectedCorrections.length ? 'warning' : 'info'} title={`修正文件「${correctionReport.fileName || corrections?.name || ''}」`}>
                <p>
                  共 {correctionReport.total} 条：已应用 {correctionReport.applied}，未改动 {correctionReport.unchanged}，
                  已入账 {correctionReport.alreadyImported}，未采信 {correctionReport.rejected + correctionReport.unmatched.length}。
                  本次可确认 {preview.writeCount} 笔，其余 {pendingCount} 行仍留在本批次待处理。
                </p>
                {(correctionReport.unmatched.length > 0 || rejectedCorrections.length > 0) && (
                  <ul className="mt-1 list-disc pl-5">
                    {correctionReport.unmatched.map(item => <li key={`u-${item.line}`}>CSV 第 {item.line} 行：{item.reason}</li>)}
                    {rejectedCorrections.map(row => <li key={`r-${row.rowKey}`}>报表第 {row.rowNumber} 行：{row.correction.reason}</li>)}
                  </ul>
                )}
                <Button size="sm" className="mt-2" onClick={removeCorrections} disabled={loading}>移除修正文件</Button>
              </Banner>
            )}
            {preview.requiresSplit && (
              <Banner tone="info">
                共 {preview.writeCount} 条待写入，超过每次 {preview.commitLimit} 条上限：
                确认一次后系统分 {preview.batches.length} 批写入（成对流水不拆开）并保存进度；中途中断可从历史批次重新打开，
                点击「继续写入」续办，原文件无需重传，已入账的行不会重复。
              </Banner>
            )}
            {preview.accountCheck.requiresConfirmation && (
              <Banner tone="warning" title="请确认账户">
                <p>{preview.accountCheck.reason}。</p>
                <label className="mt-2 flex items-center gap-2">
                  <input type="checkbox" checked={accountConfirmed} disabled={loading}
                    onChange={e => setAccountConfirmed(e.target.checked)} />
                  我已核对，这份报表属于「{preview.sourceAccount.alias}」（{maskedAccountNumber(preview.sourceAccount)}）
                </label>
              </Banner>
            )}
            {preview.accountCheck.otherAccounts.length > 0 && (
              <Banner tone="info">
                报表还包含其他账户的流水（{preview.accountCheck.otherAccounts
                  .map(item => `${item.accountKeyLast4 ? `•••• ${item.accountKeyLast4}` : '标识不完整'}：${item.rowCount} 行`).join('；')}），
                本次跳过，请到对应账户中另行导入。
              </Banner>
            )}
            {importFormat === 'standard' && (
              <details open={preview.blockingReasons.some(item => item.code === 'MISSING_COLUMNS')}>
                <summary className="cursor-pointer text-sm font-semibold text-gray-800">列映射</summary>
                <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
                  {preview.headers.map((header, index) => (
                    <div key={`${header}-${index}`}>
                      <label className="mb-1 block truncate text-xs text-gray-500">{header || `列 ${index + 1}`}</label>
                      <Select block value={mapping?.[index] || ''} onChange={e => changeMapping(index, e.target.value)}>
                        <option value="">忽略</option>
                        {columnOptions.map(column => (
                          <option key={column.key} value={column.key}>{column.key}（{column.label}）</option>
                        ))}
                      </Select>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </Card>

          {addNotice && <Banner tone={addNotice.tone}>{addNotice.text}</Banner>}
          <ImportInstrumentIssues
            renderMissingAction={renderMissingAction}
            issues={instrumentIssues}
            matchedGroups={matchedGroups}
            symbolMap={symbolMap}
            appliedSymbolMap={instruments.appliedSymbolMap}
            selectedAssets={instruments.selectedAssets}
            savedInstruments={instruments.savedInstruments}
            onSelect={selectInstrument}
            onSaveMapping={batchFormat ? handleSaveMapping : undefined}
            savedMappings={savedMappings}
            disabled={loading}
          />
          {!batchFormat && <Banner tone="warning" title="尚未取得批次的报表格式，已暂停映射操作。请等待批次加载，或重新打开批次。" />}
          {batchFormat && <VerifiedSymbolMappings accountId={account.id} format={batchFormat} formatLabel={IMPORT_FORMAT_LABELS[batchFormat]?.label || batchFormat} disabled={loading}
            onRemoved={mapping => afterMappingChange(`已删除映射 ${mapping.key} → ${mapping.assetSymbol}。此前的确认已失效，请点击「重新预览」重新核对受影响的行。`)} />}

          {/* 流水明细：标题左、筛选右 */}
          <Card bodyClassName="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className={PANEL_TITLE}>流水明细</h3>
              <input ref={correctionInputRef} type="file" accept=".csv,text/csv" className="hidden"
                aria-label="上传修正 CSV" onChange={handleCorrectionFile} />
              <Button size="sm" onClick={() => correctionInputRef.current?.click()} disabled={loading}
                title="上传在表格中补填后的待处理 CSV，按来源标识回填到本批次对应的原报表行">
                上传修正 CSV
              </Button>
              {pendingCount > 0 && (
                <Button size="sm" onClick={handleDownloadPending}
                  disabled={loading || stale || pendingCsvMutation.isPending}
                  title={stale ? '输入已变化，请先重新预览' : '导出全部错误与待核对行，在表格中补填后用标准 CSV 导入'}>
                  {pendingCsvMutation.isPending ? '正在生成…' : `下载待处理 CSV（${pendingCount} 行）`}
                </Button>
              )}
              <Segmented role="group" label="流水明细筛选" value={rowFilter} onChange={setRowFilter}
                items={[
                  { key: 'all', label: `全部 ${preview.rows.length} 行` },
                  { key: 'pending', label: `仅待处理 ${pendingCount} 行` },
                ]} />
            </div>
            <DataTable
              variant="plain"
              density="compact"
              maxHeight="32rem"
              label="导入预览"
              rows={visibleRows.map(row => {
                return {
                  row,
                  c: row.candidate,
                  disposition: row.disposition,
                  resolution: resolutions[row.rowKey] || {},
                };
              })}
              rowKey={item => item.row.rowKey}
              rowTone={item => (item.row.disposition === 'error' ? 'danger' : item.row.disposition === 'review' ? 'warn' : null)}
              columns={previewColumns}
              empty={rowFilter === 'pending' ? '没有待处理流水。' : null}
            />
          </Card>

          {preview.positionsAfter && (preview.positionsAfter.length > 0 || pendingCount > 0) && (
            <Card bodyClassName="space-y-3">
              <div>
                <h3 className={PANEL_TITLE}>确认后持仓</h3>
                <p className="mt-0.5 text-sm text-gray-500">
                  {pendingCount > 0
                    ? `本次涉及的标的，按原币种显示。错误及待核对的 ${pendingCount} 行暂未计入。`
                    : '本次涉及的标的，按原币种显示。'}
                </p>
              </div>
              <DataTable
                variant="plain"
                density="compact"
                label="确认后持仓"
                rows={preview.positionsAfter}
                rowKey="symbol"
                columns={[
                  { key: 'symbol', title: '代码' },
                  { key: 'quantity', title: '份额', align: 'right', render: item => formatAmount(item.quantity) },
                  { key: 'remainingCost', title: '总成本', align: 'right', render: item => formatAmount(item.remainingCost) },
                  { key: 'avgCost', title: '单位成本', align: 'right', render: item => formatAmount(item.avgCost) },
                  { key: 'realizedPnl', title: '已实现盈亏', align: 'right', render: item => formatAmount(item.realizedPnl) },
                  { key: 'currency', title: '币种', render: item => item.currency || '—' },
                ]}
              />
            </Card>
          )}

        </>
      )}
    </div>
  );
}
