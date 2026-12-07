// src/pages/Transaction/ImportTransactions.jsx
// TASK-044 R4 / R7：导入仅在组合内发起 —— 路由 /portfolios/:id/transactions/import，目标组合由路径锁定。
// TASK-094：标准 CSV 完整批次预览 + 确认。
//   - 页面只读取文件文本、收集来源账户 / 列映射 / 逐行决议，并展示服务端返回的预览与当次结果；
//   - 解析、映射应用、标的派生、匹配、超卖与拆批全部由服务端完成（client 不持有业务规则）；
//   - TASK-096：报表有时间无时区时由用户确认北京 / 多伦多时区；同日顺序影响结果时由用户确认先后（服务端判定）；
//   - TASK-099：证券划转先到的一端「暂存」（服务端保存，不进账本），另一端导入时自动配对并共同确认；
//     承接成本、配对与跨币种依据均由服务端核对，页面只展示并收集决议；
//   - #110：缺失 / 无法识别的标的按服务端分组（instrumentIssues）集中处理，本批手动选择只存于页面 state；
//   - #111：「去添加」在新标签页打开标的添加页（按 createDraft 预填），保存后经 importInstrumentChannel 通知本页，
//     对应组显示「已保存 · 待重新预览」；本页文件、设置与选择保持不动，重新预览由用户统一发起；
//   - 任何输入变化都使预览失效，必须重新预览后才能确认；服务端检测到账本变化时同样要求重新预览。
//   - #112：标题行操作组（重新预览 / 确认导入 / 取消导入，提交后「查看交易记录」）。「确认导入」只认最新一次成功预览：
//     选择或添加标的后、重新预览进行中或失败时均不可提交；失败可重试，文件、设置与本批选择保留。
//     「取消导入」在提交前任何状态可用：回到组合「交易记录」，本批预览与手动选择随页面卸载丢弃（服务端不持有批次）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { Upload, Download, RefreshCw, ExternalLink, X } from 'lucide-react';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { usePortfolio } from '../../hooks/usePortfolio';
import { SOURCE_BROKERS, TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { ROUTES } from '../../constants/routes';
import { getApiErrorMessage } from '../../services/api.client';
import { createImportRunId, subscribeInstrumentSaved } from '../../services/importInstrumentChannel';
import { downloadImportTemplate } from '../../services/transactionImport.service';
import {
  useDiscardStagedTransfer,
  useImportCommit,
  useImportFormat,
  useImportPreview,
  useSourceAccounts,
  useStagedTransfers,
} from '../../hooks/useTransactionImport';
import ImportMatchResolution from './ImportMatchResolution';
import ImportInstrumentIssues from './ImportInstrumentIssues';
import { DataTable } from '../../components/DataTable';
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
  return `${pending.join('，')}；${planned}（不含待处理行）。处理后重新预览，再确认整批导入。`;
}

// 导入格式的取值、哪些格式按二进制（base64）上传、可选时区都以服务端 GET /transactions/import/format 为准
// （formats / binaryFormats / timeZoneChoices，代码审查 T4）；这里只有展示名与新建来源账户时的默认券商。
// 原格式（非 standard）由服务端自带列识别，不做列映射。
const IMPORT_FORMAT_LABELS = {
  standard: { label: '标准 CSV' },
  wealthsimple: { label: 'Wealthsimple 原格式 CSV', broker: 'wealthsimple' },
  questrade: { label: 'Questrade 原格式 XLSX', broker: 'questrade' },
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

export default function ImportTransactions() {
  const { id: portfolioId } = useParams();
  const navigate = useNavigate();
  const { data: portfolio } = usePortfolio(portfolioId);
  useBreadcrumbLabel(portfolio?.name);

  const { data: format = null } = useImportFormat();
  const [importFormat, setImportFormat] = useState('standard');
  const { data: accounts = [] } = useSourceAccounts();
  const [sourceMode, setSourceMode] = useState('new');
  const [sourceId, setSourceId] = useState('');
  const [broker, setBroker] = useState('other');
  const [alias, setAlias] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [timeZone, setTimeZone] = useState('');
  const [file, setFile] = useState(null);
  const [mapping, setMapping] = useState(null);
  const [accountSelector, setAccountSelector] = useState('');
  const [resolutions, setResolutions] = useState({});
  // TASK-102 / #110：本批手动选择的标的（键为服务端给出的 instrumentIssues[].key = symbolMapKey）。
  // 只存于页面 state：换文件 / 换格式即清空，新批次不沿用。
  const [symbolMap, setSymbolMap] = useState({});
  // 最近一次成功预览所用的选择（判断「已修改，请重新预览」）、所选标的的展示信息、出现过的待匹配组
  const [appliedSymbolMap, setAppliedSymbolMap] = useState({});
  const [selectedAssets, setSelectedAssets] = useState({});
  const [knownMatchGroups, setKnownMatchGroups] = useState({});
  // #111：本页实例标识（区分多个导入页）与已在添加页保存、尚未重新预览的组（键为 instrumentIssues[].key）
  const [importRunId] = useState(createImportRunId);
  const [savedInstruments, setSavedInstruments] = useState({});
  const [addNotice, setAddNotice] = useState(null);
  const [rowFilter, setRowFilter] = useState('all');
  const [preview, setPreview] = useState(null);
  const [stale, setStale] = useState(false);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const { data: stagedTransfers = [] } = useStagedTransfers();
  const discardStaged = useDiscardStagedTransfer();
  const previewMutation = useImportPreview();
  // 输入修订号：任何使预览失效的变化（输入、选择、添加页保存通知）都递增。预览请求记下发起时的修订号，
  // 只有发起后没有新变化的那次预览才能清除失效与「待重新预览」标记；previewSeq 让过期的响应直接作废。
  const revisionRef = useRef(0);
  const previewSeqRef = useRef(0);
  const commitMutation = useImportCommit();

  // 已有来源账户时默认选择第一个（只在首次加载到列表时）
  const [accountsDefaulted, setAccountsDefaulted] = useState(false);
  useEffect(() => {
    if (accountsDefaulted || !accounts.length) return;
    setAccountsDefaulted(true);
    setSourceMode('existing');
    setSourceId(accounts[0].id);
  }, [accounts, accountsDefaulted]);

  // #111：接收添加页的保存通知；只更新展示，是否匹配以重新预览时服务端判定为准
  useEffect(() => subscribeInstrumentSaved(importRunId, (message) => {
    revisionRef.current += 1;
    setSavedInstruments(current => ({ ...current, [message.key]: { ...message, revision: revisionRef.current } }));
    // #112：目录已变化，先前预览不能再用于提交（无预览时 stale 无影响；成功预览会清除）
    setStale(true);
    setAddNotice({ tone: 'success', text: `已保存 ${message.symbol}。可以继续添加其他标的，或点击「重新预览」。` });
  }), [importRunId]);

  // 任一输入变化 → 预览失效（必须重新预览才能确认）
  const invalidate = () => { revisionRef.current += 1; if (preview) setStale(true); setResult(null); };

  const sourceAccount = useMemo(() => {
    if (sourceMode === 'existing') return alias.trim() ? { id: sourceId, alias: alias.trim() } : { id: sourceId };
    return { broker, alias: alias.trim(), ...(accountNumber.trim() ? { accountNumber: accountNumber.trim() } : {}) };
  }, [sourceMode, sourceId, broker, alias, accountNumber]);

  const formatOptions = (format?.formats || ['standard'])
    .map(value => ({ value, label: IMPORT_FORMAT_LABELS[value]?.label || value, broker: IMPORT_FORMAT_LABELS[value]?.broker }));
  const isBinaryFormat = (format?.binaryFormats || []).includes(importFormat);
  const timeZoneOptions = [
    { value: '', label: '未确认（报表时间带时区时无需选择）' },
    ...(format?.timeZoneChoices || []).map(value => ({ value, label: TIME_ZONE_LABELS[value] || value })),
  ];

  const buildPayload = (overrides = {}) => ({
    portfolioId,
    format: importFormat,
    file: file && (isBinaryFormat
      ? { name: file.name, encoding: 'base64', content: file.base64 }
      : { name: file.name, encoding: 'text', content: file.text }),
    sourceAccount,
    ...(Object.keys(symbolMap).length ? { symbolMap } : {}),
    ...(mapping ? { mapping } : {}),
    ...(accountSelector ? { accountSelector } : {}),
    ...(timeZone ? { timeZone } : {}),
    resolutions,
    ...overrides,
  });

  const resetSelections = () => {
    setSymbolMap({});
    setAppliedSymbolMap({});
    setSelectedAssets({});
    setKnownMatchGroups({});
    setSavedInstruments({});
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
      setFile({ name: picked.name, text: new TextDecoder('utf-8').decode(bytes), base64: toBase64(bytes) });
      resetSelections();
      setMapping(null);
      setAccountSelector('');
      setResolutions({});
      setPreview(null);
      setStale(false);
      setResult(null);
      setError('');
      setLoading(false);
    };
    reader.readAsArrayBuffer(picked);
  };

  const runPreview = async (overrides) => {
    if (!file) { setError('请先选择报表文件'); return; }
    if (sourceMode === 'new' && !alias.trim()) { setError('请填写来源账户别名'); return; }
    setLoading(true);
    setError('');
    setResult(null);
    // #112：重新预览一开始旧预览即失效；失败时保持失效（不可提交），成功才恢复
    if (preview) setStale(true);
    const startRevision = revisionRef.current;
    const seq = ++previewSeqRef.current;
    try {
      const payload = buildPayload(overrides);
      const data = await previewMutation.mutateAsync(payload);
      if (seq !== previewSeqRef.current) return; // 已有更新的预览请求或已换文件
      const changedSince = revisionRef.current !== startRevision;
      setPreview(data);
      setAppliedSymbolMap(payload.symbolMap || {});
      setKnownMatchGroups(current => ({
        ...current,
        ...Object.fromEntries((data.instrumentIssues || []).filter(group => group.kind === 'match').map(group => [group.key, group])),
      }));
      setMapping(data.mapping);
      setAccountSelector(data.accountSelector || '');
      // 发起本次预览前保存的标的已由本次预览按当前目录重新判定：其「待重新预览」标记随之清除；
      // 预览进行中才到达的保存通知（或期间改了输入 / 选择）不在本次结果内，标记与失效状态保留
      setSavedInstruments(current => Object.fromEntries(
        Object.entries(current).filter(([, saved]) => saved.revision > startRevision)));
      if (!changedSince) setAddNotice(null);
      setStale(changedSince);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      setError(`${getApiErrorMessage(err, '预览失败')}。原文件、设置和已选匹配均已保留，可点击「${preview ? '重新预览' : '生成预览'}」重试。`);
    } finally {
      if (seq === previewSeqRef.current) setLoading(false);
    }
  };

  const handleCommit = async () => {
    if (!preview || stale || preview.blocking) return;
    setLoading(true);
    setError('');
    try {
      const data = await commitMutation.mutateAsync(buildPayload({
        previewToken: preview.previewToken,
        ledgerFingerprint: preview.ledgerFingerprint,
      }));
      setResult(data);
      setStale(true);
      if (sourceMode === 'new' && data.sourceAccountId) {
        // 新建的来源账户已落库：后续批次 / 重新预览按 id 引用同一身份
        setSourceMode('existing');
        setSourceId(data.sourceAccountId);
      }
    } catch (err) {
      if (err.code === 'PREVIEW_STALE' || err.code === 'IMPORT_IN_PROGRESS') setStale(true);
      setError(getApiErrorMessage(err, '导入失败'));
    } finally {
      setLoading(false);
    }
  };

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

  // #110：为一组报表标的选择已有标的（候选或搜索结果）；asset 为 null 表示清除选择
  const selectInstrument = (key, asset) => {
    setSymbolMap(current => {
      const next = { ...current };
      if (asset) next[key] = asset.symbol; else delete next[key];
      return next;
    });
    setSelectedAssets(current => ({ ...current, [key]: asset }));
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
    const saved = savedInstruments[group.key];
    return (
      <div className="flex flex-wrap items-center gap-3">
        {saved && (
          <span className="text-sm text-emerald-700">已保存 {saved.symbol} · 待重新预览</span>
        )}
        {group.createDraft && (
          <Button size="sm" variant={saved ? 'link' : 'default'} disabled={loading || Boolean(result)}
            icon={<ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />}
            aria-label={`去添加 ${group.rawSymbol}（新标签页）`}
            onClick={() => openAddInstrument(group)}>
            {saved ? '重新打开添加页' : `去添加 ${group.rawSymbol}`}
          </Button>
        )}
      </div>
    );
  };

  const resultRowsByKey = useMemo(
    () => new Map((result?.rows || []).map(row => [row.rowKey, row])),
    [result]
  );
  const columnOptions = format?.columns || [];
  const canCommit = Boolean(preview && !stale && !preview.blocking && !loading);
  // #112：结束本批（不写账本）。已保存到标的管理的标的不受影响
  const cancelImport = () => navigate(ROUTES.PORTFOLIO_TX_TAB(portfolioId));
  const backToTransactions = cancelImport;
  const commitHint = !preview ? null
    : loading ? '处理中…'
      : stale && !result ? '预览已失效，请先重新预览'
        : preview.blocking && !result ? '存在待处理项，整批不可提交'
          : null;
  const instrumentIssues = preview?.instrumentIssues || [];
  const issueKeys = new Set(instrumentIssues.map(group => group.key));
  // 已按本批选择匹配成功的组：保留展示，便于核对或改选
  const matchedGroups = Object.values(knownMatchGroups)
    .filter(group => !issueKeys.has(group.key) && appliedSymbolMap[group.key]);
  const pendingCount = preview ? (preview.counts.error || 0) + (preview.counts.review || 0) : 0;
  const visibleRows = (preview?.rows || [])
    .filter(row => rowFilter === 'all' || row.disposition === 'error' || row.disposition === 'review');

  // 预览表列定义（TASK-093 导入预览；DataTable 统一表格样式）
  const previewColumns = [
    {
      key: 'rowNumber',
      title: '行号',
      nowrap: true,
      cellTitle: ({ row }) => row.rowNumberKind === 'original' ? '原报表行号' : '上传文件行号',
      render: ({ row }) => (
        <>
          {row.rowNumber}{row.rowNumberKind === 'file' ? '（文件）' : ''}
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
      key: 'action',
      title: '类型',
      render: ({ c }) => (c ? (TRANSACTION_ACTION_LABELS[c.action] || c.activityType) : '—'),
    },
    {
      key: 'reportSymbol',
      title: '报表代码',
      render: ({ c }) => (c?.reportSymbol || '—'),
    },
    {
      key: 'symbol',
      title: '匹配标的',
      render: ({ row, c }) => (row.instrumentKey || !c?.symbol ? <span className="text-gray-500">—</span> : c.symbol),
    },
    {
      key: 'tradeTime',
      title: '成交时间',
      nowrap: true,
      render: ({ c }) => (formatTradeTime(c)),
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
    <div className="max-w-6xl mx-auto space-y-6">
      {/* #112：批次操作组（页面标题由布局面包屑给出） */}
      <div className="flex flex-wrap items-center justify-end gap-3">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="批次操作">
          {commitHint && <span className="text-sm text-amber-800" aria-live="polite">{commitHint}</span>}
          {preview && (
            <Button onClick={() => runPreview()} disabled={loading || !file}
              icon={<RefreshCw className="h-4 w-4" aria-hidden="true" />}>
              重新预览
            </Button>
          )}
          {result ? (
            <Button variant="primary" onClick={backToTransactions}>查看交易记录 →</Button>
          ) : (
            <>
              {preview && (
                <Button variant="primary" onClick={handleCommit} disabled={!canCommit}
                  icon={<Upload className="h-4 w-4" aria-hidden="true" />}>
                  {loading ? '处理中…' : '确认导入'}
                </Button>
              )}
              <Button onClick={cancelImport} disabled={commitMutation.isPending}
                icon={<X className="h-4 w-4" aria-hidden="true" />}>
                取消导入
              </Button>
            </>
          )}
        </div>
      </div>

      {/* 目标组合（锁定）、来源账户、文件 */}
      <Card bodyClassName="space-y-4">
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <label className="mb-1 block text-sm text-gray-700">目标组合</label>
            <div className="rounded border bg-gray-50 px-3 py-2 text-sm text-gray-800">{portfolio?.name || '加载中…'}</div>
          </div>
          <div>
            <label className="mb-1 block text-sm text-gray-700">
              报表无时区时按此解读成交时间
              {preview?.requiresTimeZone && <span className="ml-2 text-amber-700">（需确认）</span>}
            </label>
            <Select block value={timeZone} onChange={e => { setTimeZone(e.target.value); invalidate(); }}
             >
              {timeZoneOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </div>
        </div>

        <fieldset className="space-y-3 rounded border p-4">
          <legend className="px-1 text-sm text-gray-700">来源账户（每份报表对应一个来源账户）</legend>
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-1">
              <input type="radio" checked={sourceMode === 'existing'} disabled={!accounts.length}
                onChange={() => { setSourceMode('existing'); invalidate(); }} /> 选择已有账户
            </label>
            <label className="flex items-center gap-1">
              <input type="radio" checked={sourceMode === 'new'}
                onChange={() => { setSourceMode('new'); invalidate(); }} /> 新建账户
            </label>
          </div>
          {sourceMode === 'existing' ? (
            <div className="grid gap-3 md:grid-cols-2">
              <Select value={sourceId} onChange={e => { setSourceId(e.target.value); invalidate(); }}
                aria-label="来源账户">
                {accounts.map(account => (
                  <option key={account.id} value={account.id}>
                    {account.alias}（{SOURCE_BROKERS.find(b => b.value === account.broker)?.label || account.broker}
                    {account.accountKeyLast4 ? ` …${account.accountKeyLast4}` : ''}）
                  </option>
                ))}
              </Select>
              <Input value={alias} onChange={e => { setAlias(e.target.value); invalidate(); }} maxLength={60}
                placeholder="修改别名（可选，不影响账户身份）" />
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-3">
              <Select value={broker} onChange={e => { setBroker(e.target.value); invalidate(); }}
                aria-label="券商">
                {SOURCE_BROKERS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </Select>
              <Input value={alias} onChange={e => { setAlias(e.target.value); invalidate(); }} maxLength={60}
                placeholder="账户别名（必填）" />
              <Input value={accountNumber} onChange={e => { setAccountNumber(e.target.value); invalidate(); }}
                placeholder="账号（可选，仅保存哈希与末 4 位）" />
            </div>
          )}
        </fieldset>

        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="mb-1 block text-sm text-gray-700">报表格式</label>
            <Select value={importFormat} aria-label="报表格式"
              onChange={e => {
                setImportFormat(e.target.value);
                const option = formatOptions.find(item => item.value === e.target.value);
                if (option?.broker && sourceMode === 'new') setBroker(option.broker);
                resetSelections();
                setMapping(null);
                setResolutions({});
                invalidate();
              }}
             >
              {formatOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </div>
          <div className="grow">
            <label className="mb-1 block text-sm text-gray-700">报表文件（标准模板格式可上传后手动列映射；Wealthsimple CSV / Questrade XLSX 原格式直接上传）</label>
            <input type="file" accept={isBinaryFormat ? '.xlsx' : '.csv,text/csv'} onChange={handleFile} className="w-full rounded border px-3 py-2 text-sm" />
          </div>
          <Button
            onClick={async () => {
              try { saveText('portomind-transactions-template.csv', await downloadImportTemplate()); }
              catch (err) { setError(getApiErrorMessage(err, '模板下载失败')); }
            }}
           >
            <Download className="w-4 h-4" /> 下载标准模板
          </Button>
          <Button variant="primary" onClick={() => runPreview()} disabled={loading || !file}
           >
            <RefreshCw className="w-4 h-4" /> {preview ? '重新预览' : '生成预览'}
          </Button>
        </div>
        {file && <p className="text-xs text-gray-500">已读取：{file.name}</p>}
        {error && <Banner tone="danger">{error}</Banner>}
      </Card>

      {stagedTransfers.length > 0 && (
        <Card bodyClassName="space-y-2 text-sm">
          <p className="font-semibold text-gray-800">暂存待配对的证券划转（{stagedTransfers.length}）</p>
          <p className="text-gray-500">先到的一端不进账本；导入另一端的报表时自动配对并共同确认。放弃后需重新提供该端的报表行。</p>
          <ul className="divide-y">
            {stagedTransfers.map(leg => (
              <li key={leg.id} className="flex flex-wrap items-center justify-between gap-2 py-1">
                <span>
                  {leg.direction === 'out' ? '转出' : '转入'} {leg.symbol} × {leg.quantity} · {String(leg.date).slice(0, 10)}
                  {' · '}{leg.portfolioName || leg.portfolioId}
                  {leg.rowNumber ? ` · ${leg.fileName || ''} 第 ${leg.rowNumber} 行` : ''}
                </span>
                <Button variant="danger-link"
                  onClick={async () => {
                    try { await discardStaged.mutateAsync(leg.id); invalidate(); }
                    catch (err) { setError(getApiErrorMessage(err, '放弃暂存失败')); }
                  }}>
                  放弃暂存
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {preview && (
        <Card bodyClassName="space-y-5">
          {stale && !result && !loading && (
            <Banner tone="warning">
              输入已变化或账本已更新：当前预览已失效，请点击「重新预览」后再确认。
            </Banner>
          )}

          <div className="grid gap-2 text-sm md:grid-cols-3">
            <div>目标：<strong>{preview.target.name}</strong></div>
            <div>
              来源：<strong>{preview.sourceAccount.alias}</strong>
              {preview.sourceAccount.accountKeyLast4 ? ` …${preview.sourceAccount.accountKeyLast4}` : ''}
              {preview.sourceAccount.isNew ? '（确认时新建）' : ''}
            </div>
            <div>
              文件：{preview.fileName || '—'}
              {' · '}{IMPORT_FORMAT_LABELS[preview.format]?.label || preview.format}
              {' · '}{preview.counts.total} 行
            </div>
          </div>
          <p className="text-sm text-gray-700">
            {describeBatch(preview.counts)}
          </p>

          {preview.accounts.length > 1 && (
            <div className="space-y-1 text-sm">
              <label className="block text-gray-700">报表包含多个账户，请选择本次导入的账户（其余账户请另行导入）</label>
              <Select value={accountSelector}
                onChange={e => { setAccountSelector(e.target.value); invalidate(); }}
               >
                <option value="">请选择</option>
                {preview.accounts.map(item => (
                  <option key={item.selector} value={item.selector}>…{item.accountKeyLast4}（{item.rowCount} 行）</option>
                ))}
              </Select>
            </div>
          )}

          {importFormat === 'standard' && (
          <details open={preview.blockingReasons.some(item => item.code === 'MISSING_COLUMNS')}>
            <summary className="cursor-pointer font-semibold text-gray-800">列映射</summary>
            <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
              {preview.headers.map((header, index) => (
                <div key={`${header}-${index}`}>
                  <label className="mb-1 block truncate text-xs text-gray-500">{header || `列 ${index + 1}`}</label>
                  <Select block value={mapping?.[index] || ''} onChange={e => changeMapping(index, e.target.value)}
                   >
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

          <div className="flex flex-wrap gap-4 text-sm">
            {PREVIEW_COUNT_KEYS.map(key => (
              <span key={key} className={DISPOSITION_STYLES[key]}>{DISPOSITION_LABELS[key]} {preview.counts[key] ?? 0}</span>
            ))}
          </div>
          {preview.blockingReasons.length > 0 && (
            <ul className="list-disc pl-5 text-sm text-red-700">
              {preview.blockingReasons.map(item => <li key={item.code}>{item.reason}</li>)}
            </ul>
          )}
          {preview.requiresSplit && (
            <Banner tone="info">
              共 {preview.writeCount} 条待写入，超过每次 {preview.commitLimit} 条上限：
              本次确认提交第 1 批（{preview.batches[0].count} 条，成对流水不拆开），完成后重新预览同一文件即继续下一批（已入账的行自动跳过）。
            </Banner>
          )}

          {addNotice && <Banner tone={addNotice.tone}>{addNotice.text}</Banner>}
          <ImportInstrumentIssues
            renderMissingAction={renderMissingAction}
            issues={instrumentIssues}
            matchedGroups={matchedGroups}
            symbolMap={symbolMap}
            appliedSymbolMap={appliedSymbolMap}
            selectedAssets={selectedAssets}
            onSelect={selectInstrument}
            disabled={loading || Boolean(result)}
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium text-gray-800 text-sm">流水明细</p>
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
              const committed = resultRowsByKey.get(row.rowKey);
              return {
                row,
                c: row.candidate,
                disposition: committed?.disposition || row.disposition,
                resolution: resolutions[row.rowKey] || {},
              };
            })}
            rowKey={item => item.row.rowKey}
            rowTone={item => (item.row.disposition === 'error' ? 'danger' : item.row.disposition === 'review' ? 'warn' : null)}
            columns={previewColumns}
            empty={rowFilter === 'pending' ? '没有待处理流水。' : null}
          />

          {preview.positionsAfter && (preview.positionsAfter.length > 0 || pendingCount > 0) && (
            <div className="space-y-1 text-sm">
              <p className="font-medium text-gray-800">确认后持仓（本次涉及的标的，按原币种）</p>
              {pendingCount > 0 && (
                <p className="text-xs text-amber-800">按原币种展示已核对流水的预计结果，错误及待核对的 {pendingCount} 行暂未计入。</p>
              )}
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
            </div>
          )}

          {!result && (
            <div className="flex items-center gap-3">
              <Button variant="primary" onClick={handleCommit} disabled={!canCommit}
                icon={<Upload className="h-4 w-4" aria-hidden="true" />}>
                {loading ? '处理中…' : '确认导入'}
              </Button>
              {commitHint && <span className="text-sm text-amber-800">{commitHint}</span>}
            </div>
          )}

          {result && (
            <div className="rounded bg-gray-50 p-4 text-sm space-y-1">
              <p className="font-medium text-gray-800">当次导入结果</p>
              <p>新增：<strong className="text-emerald-700">{result.added}</strong> 条 · 更新：{result.updated} 条 · 跳过：{result.skipped} 条 · 待核对：{result.review} 条</p>
              {(result.staged > 0 || result.counterpartsWritten > 0) && (
                <p className="text-indigo-800">
                  证券划转：暂存待配对 {result.staged || 0} 端（两边账本未变）· 同次写入对端组合 {result.counterpartsWritten || 0} 条
                </p>
              )}
              {result.deferred > 0 && <p className="text-blue-800">尚有 {result.deferred} 条留待下一批：请点击「重新预览」继续。</p>}
              <Button variant="link" onClick={backToTransactions} className="mt-2">查看交易记录 →</Button>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
