// client/src/components/OpsCenter/CollectionRecordsPanel.jsx
//
// TASK-075：资产数据 tab 的「采集记录」子视图。
// - 记录来自 TaskRun / TaskSkip（GET /api/ops-center/task-runs），不读取服务器原始日志；
// - 筛选（操作类型/资产/时间）与分页全部交给服务端，客户端不拉全量切片；
// - run 详情的逐资产明细由服务端归一（assetResults），这里只做展示；
// - admin 与 member 看到同样的只读记录；缺失值显示「—」，不补 0。

import { Fragment, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../auth/authContext';
import { retryHistoryRefetchBatch } from '../../services/history-refetch.service';
import { ROUTES } from '../../constants/routes';
import { EmptyState, ErrorState, LoadingState } from '../DataState';
import { colors } from '../../constants/design-tokens';
import { DataTable, TablePager } from '../DataTable';
import {
  OPS_PRICE_SYNC_TASK_NAME,
  OPS_RECORD_TYPES,
  OPS_REFETCH_BATCH_TASK_NAME,
  OPS_RECORDS_DEFAULT_PAGE_SIZE
} from '../../constants/opsCenter';
import { useTaskRecords } from '../../hooks/useTaskRecords';
import { useOpsTaskRun } from '../../hooks/useOpsTaskRun';
import { useOpsCenterAssets } from '../../hooks/useOpsCenterAssets';
import { getApiErrorMessage } from '../../services/api.client';
import { Button, Input, Select } from '../ui';

const UNKNOWN_TEXT = '—';

const RUN_STATUS_VIEW = Object.freeze({
  SUCCEEDED: { label: '成功', color: colors.statusOk },
  PARTIAL: { label: '部分失败', color: colors.statusWarn },
  FAILED: { label: '失败', color: colors.statusBad },
  RUNNING: { label: '运行中', color: colors.statusIdle },
  SKIPPED: { label: '已跳过', color: colors.statusIdle }
});

const ASSET_STATUS_VIEW = Object.freeze({
  pending: { label: '待处理', color: colors.statusIdle },
  running: { label: '抓取中', color: colors.statusIdle },
  succeeded: { label: '成功', color: colors.statusOk },
  partial: { label: '部分完成', color: colors.statusWarn },
  failed: { label: '失败', color: colors.statusBad },
  skipped: { label: '跳过', color: colors.statusIdle },
  unknown: { label: '无法判断', color: colors.statusIdle }
});

const REASON_LABELS = Object.freeze({
  ALREADY_RUNNING: '已有同类任务在运行',
  DUPLICATE_RUN_KEY: '重复触发',
  MARKET_CLOSED: '休市',
  GAP: '存在缺失交易日',
  ERROR: '检查出错',
  INSUFFICIENT_SAMPLE: '样本不足，未检查',
  SKIPPED_NO_LAUNCH_DATE: '缺少上市日期，未检查',
  ASSET_INACTIVE: '提交后已停用',
  ASSET_DELETED: '提交后已删除',
  ATTEMPTS_EXHAUSTED: '多次中断后停止'
});

const MARKET_GROUP_LABELS = Object.freeze({ CN: 'CN-HK', US_CA: 'US-CA' });

const TYPE_LABELS = Object.freeze(Object.fromEntries(OPS_RECORD_TYPES.map((type) => [type.value, type.label])));

const EMPTY_FILTERS = Object.freeze({ taskName: '', assetId: '', from: '', to: '' });

function formatTime(value) {
  if (!value) return UNKNOWN_TEXT;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? UNKNOWN_TEXT : date.toLocaleString('zh-CN', { hour12: false });
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return UNKNOWN_TEXT;
  if (ms < 1000) return `${ms} 毫秒`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function rangeText(from, to) {
  if (!from && !to) return null;
  if (!to || from === to) return from || to;
  return `${from || UNKNOWN_TEXT} ~ ${to}`;
}

function reasonText(reason) {
  return reason ? (REASON_LABELS[reason] || reason) : null;
}

function scopeText(record) {
  if (record.kind === 'skip') {
    return `跳过：${reasonText(record.reason) || UNKNOWN_TEXT}`;
  }
  const scope = record.scope || {};
  const parts = [];
  if (record.taskName === OPS_PRICE_SYNC_TASK_NAME) {
    parts.push(scope.marketGroup ? (MARKET_GROUP_LABELS[scope.marketGroup] || scope.marketGroup) : '全部 active');
  }
  if (scope.symbol) parts.push(scope.symbol);
  else if (Number.isFinite(scope.assetCount)) parts.push(`${scope.assetCount} 只资产`);
  const range = rangeText(scope.from, scope.to);
  if (range) parts.push(range);
  return parts.length > 0 ? parts.join(' · ') : UNKNOWN_TEXT;
}

function countText(record, field) {
  const value = record.counts?.[field];
  return Number.isFinite(value) ? value : UNKNOWN_TEXT;
}

function StatusBadge({ view, testid, status }) {
  const resolved = view || { label: status || UNKNOWN_TEXT, color: colors.statusIdle };
  return (
    <span data-testid={testid} data-status={status || 'unknown'} style={{ color: resolved.color }}>
      {resolved.label}
    </span>
  );
}

function missingRangesText(row) {
  if (!Array.isArray(row.missingRanges) || row.missingRanges.length === 0) return null;
  // 有代码时缺口可点击进入历史价格页，预填区间首日供手工补录（#141）。
  const items = row.missingRanges.map((range, index) => (
    <Fragment key={`${range.from}-${range.to}`}>
      {index > 0 && '、'}
      {row.symbol
        ? <Link className="underline" to={ROUTES.PRICE_HISTORY(row.symbol, range.from)}>{rangeText(range.from, range.to)}</Link>
        : rangeText(range.from, range.to)}
    </Fragment>
  ));
  return <>{items}{row.missingRangesTruncated ? ' 等（已截断）' : null}</>;
}

// #144 只把失败与部分失败的资产开成一个新批次，原记录保留。
function RetryFailedBatch({ runId }) {
  const { isAdmin } = useAuth();
  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: retryHistoryRefetchBatch,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['ops-center-task-records'] })
  });
  if (!isAdmin) return null;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        size="sm"
        data-testid="ops-record-retry-failed"
        disabled={retry.isPending || retry.isSuccess}
        onClick={() => retry.mutate(runId)}
      >
        重试失败项
      </Button>
      {retry.isSuccess && <span style={{ color: colors.textMuted }}>已提交新批次，见记录列表</span>}
      {retry.error && (
        <span role="alert" style={{ color: colors.statusBad }}>{getApiErrorMessage(retry.error, '重试失败')}</span>
      )}
    </div>
  );
}

function RecordDetail({ runId }) {
  const { run, isLoading, error } = useOpsTaskRun(runId);
  // 批量补缺失的父任务不带缺失区间，逐资产区间在子任务详情里展开查看。
  const [openChildId, setOpenChildId] = useState(null);
  if (isLoading) return <LoadingState>明细加载中…</LoadingState>;
  if (error) {
    return <ErrorState>{getApiErrorMessage(error, '运行明细加载失败')}</ErrorState>;
  }
  if (!run) return null;
  const rows = run.assetResults;
  const runFailures = Array.isArray(run.failures) ? run.failures : [];
  const isRefetchBatch = run.taskName === OPS_REFETCH_BATCH_TASK_NAME;
  const retryable = isRefetchBatch && run.status !== 'RUNNING'
    && (rows || []).some((row) => row.status === 'failed' || row.status === 'partial');

  return (
    <div data-testid="ops-record-detail" className="space-y-2 text-sm">
      {retryable && <RetryFailedBatch runId={runId} />}
      {!Array.isArray(rows) ? (
        <div data-testid="ops-record-detail-empty" style={{ color: colors.textMuted }}>
          {run.status === 'RUNNING' ? '任务运行中，结束后显示逐资产明细' : '本次运行没有逐资产明细'}
        </div>
      ) : rows.length === 0 ? (
        <div data-testid="ops-record-detail-empty" style={{ color: colors.textMuted }}>本次运行未涉及资产</div>
      ) : (
        <DataTable
          variant="plain"
          density="compact"
          testId="ops-record-asset-table"
          rows={rows}
          rowKey={(row, index) => `${row.assetId || 'asset'}-${index}`}
          rowProps={() => ({ 'data-testid': 'ops-record-asset-row' })}
          renderExpanded={row => (row.childRunId && row.childRunId === openChildId
            ? <RecordDetail runId={row.childRunId} />
            : null)}
          expandedProps={() => ({ 'data-testid': 'ops-record-child-detail' })}
          columns={[
            {
              key: 'asset', title: '资产', nowrap: true,
              render: row => (
                <>
                  <span className="font-semibold">{row.symbol || row.assetId || UNKNOWN_TEXT}</span>
                  {row.market && <span style={{ color: colors.textMuted }}> · {row.market}</span>}
                </>
              ),
            },
            {
              key: 'status', title: '结果', nowrap: true,
              render: row => <StatusBadge view={ASSET_STATUS_VIEW[row.status]} status={row.status} testid="ops-record-asset-status" />,
            },
            {
              key: 'reason', title: '原因',
              cellProps: () => ({ 'data-testid': 'ops-record-asset-reason' }),
              render: row => [reasonText(row.reason), row.message].filter(Boolean).join('：') || UNKNOWN_TEXT,
            },
            { key: 'range', title: '区间 / 价格日', nowrap: true, render: row => rangeText(row.from, row.to) || row.priceDate || UNKNOWN_TEXT },
            { key: 'missingCount', title: '剩余缺失', render: row => (Number.isFinite(row.missingCount) ? `${row.missingCount} 天` : UNKNOWN_TEXT) },
            {
              key: 'missingRanges', title: '缺失区间',
              cellProps: () => ({ 'data-testid': 'ops-record-asset-missing-ranges' }),
              render: row => missingRangesText(row) || UNKNOWN_TEXT,
            },
            {
              key: 'child', title: '子任务', nowrap: true,
              render: row => {
                if (!row.childRunId) return UNKNOWN_TEXT;
                const childOpen = row.childRunId === openChildId;
                return (
                  <Button variant="link" data-testid="ops-record-child-toggle" onClick={() => setOpenChildId(childOpen ? null : row.childRunId)}>
                    {childOpen ? '收起' : (isRefetchBatch ? '明细' : '缺失区间')}
                  </Button>
                );
              },
            },
          ]}
        />
      )}
      {runFailures.length > 0 && !Array.isArray(rows) && (
        <div data-testid="ops-record-run-failures" role="alert" style={{ color: colors.statusBad }}>
          {runFailures.map((failure) => failure.message || failure.category).filter(Boolean).join('；')}
        </div>
      )}
    </div>
  );
}

export default function CollectionRecordsPanel() {
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [page, setPage] = useState(1);
  const [openRunId, setOpenRunId] = useState(null);
  const pageSize = OPS_RECORDS_DEFAULT_PAGE_SIZE;

  const { records, pagination, isLoading, isFetching, error } = useTaskRecords({ ...filters, page, pageSize });
  // 资产下拉：取全部资产（含停用）的第一页，按代码排序；只用于筛选选项。
  const assetOptions = useOpsCenterAssets({ active: 'all', pageSize: 100, sortBy: 'symbol', sortOrder: 'asc' });

  const updateFilter = (patch) => {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
    setOpenRunId(null);
  };

  const total = Number(pagination?.total) || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const hasFilters = Object.values(filters).some(Boolean);

  return (
    <div className="space-y-3" data-testid="ops-records-panel">
      <div className="flex flex-wrap items-center gap-3 text-sm" style={{ color: colors.textSecondary }}>
        <label>
          操作类型
          <Select
            data-testid="ops-records-type"
            value={filters.taskName}
            onChange={(event) => updateFilter({ taskName: event.target.value })}
            className="ml-2"
          >
            <option value="">全部</option>
            {OPS_RECORD_TYPES.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
          </Select>
        </label>
        <label>
          资产
          <Select
            data-testid="ops-records-asset"
            value={filters.assetId}
            onChange={(event) => updateFilter({ assetId: event.target.value })}
            className="ml-2"
          >
            <option value="">全部资产</option>
            {assetOptions.assets.map((asset) => (
              <option key={asset.assetId} value={asset.assetId}>{asset.symbol || asset.assetId}</option>
            ))}
          </Select>
        </label>
        <label>
          从
          <Input
            type="date"
            data-testid="ops-records-from"
            value={filters.from}
            onChange={(event) => updateFilter({ from: event.target.value })}
            className="ml-2"
          />
        </label>
        <label>
          到
          <Input
            type="date"
            data-testid="ops-records-to"
            value={filters.to}
            onChange={(event) => updateFilter({ to: event.target.value })}
            className="ml-2"
          />
        </label>
        {hasFilters && (
          <Button
            data-testid="ops-records-reset"
            onClick={() => updateFilter(EMPTY_FILTERS)}
          >
            清除筛选
          </Button>
        )}
      </div>

      <div className="text-sm" style={{ color: colors.textMuted }}>
        记录来自任务运行档案（TaskRun / 跳过事件），不是服务器原始日志。
        {filters.assetId && (
          <span data-testid="ops-records-asset-hint">按资产筛选时不含跳过事件（跳过事件不关联具体资产）。</span>
        )}
      </div>

      {isLoading ? (
        <div data-testid="ops-records-loading"><LoadingState>采集记录加载中…</LoadingState></div>
      ) : error ? (
        <div data-testid="ops-records-error">
          <ErrorState>{getApiErrorMessage(error, '采集记录加载失败')}</ErrorState>
        </div>
      ) : records.length === 0 ? (
        <div data-testid="ops-records-empty">
          <EmptyState>{hasFilters ? '没有匹配的采集记录' : '暂无采集记录'}</EmptyState>
        </div>
      ) : (
        <DataTable
          testId="ops-records-table"
          rows={records}
          rowKey={record => record.runId || record.skipId}
          rowProps={record => ({ 'data-testid': 'ops-record-row', 'data-kind': record.kind })}
          renderExpanded={record => (record.runId && record.runId === openRunId
            ? <RecordDetail runId={record.runId} />
            : null)}
          columns={[
            { key: 'startedAt', title: '时间', nowrap: true, render: record => formatTime(record.startedAt) },
            {
              key: 'type', title: '操作类型', nowrap: true,
              cellProps: () => ({ 'data-testid': 'ops-record-type' }),
              render: record => (
                <>
                  {TYPE_LABELS[record.taskName] || record.taskName || UNKNOWN_TEXT}
                  {record.trigger === 'SCHEDULED' && (
                    <span style={{ color: colors.textMuted, fontSize: 11 }}> · 定时</span>
                  )}
                </>
              ),
            },
            { key: 'scope', title: '范围', cellProps: () => ({ 'data-testid': 'ops-record-scope' }), render: scopeText },
            {
              key: 'status', title: '状态', nowrap: true,
              render: record => <StatusBadge view={RUN_STATUS_VIEW[record.status]} status={record.status} testid="ops-record-status" />,
            },
            { key: 'total', title: '总数', align: 'right', cellProps: () => ({ 'data-testid': 'ops-record-total' }), render: record => countText(record, 'totalCount') },
            { key: 'success', title: '成功', align: 'right', cellProps: () => ({ 'data-testid': 'ops-record-success' }), render: record => countText(record, 'successCount') },
            { key: 'failure', title: '失败', align: 'right', cellProps: () => ({ 'data-testid': 'ops-record-failure' }), render: record => countText(record, 'failureCount') },
            { key: 'duration', title: '耗时', nowrap: true, render: record => formatDuration(record.durationMs) },
            {
              key: 'detail', title: '明细', nowrap: true,
              render: record => {
                if (!record.runId) return UNKNOWN_TEXT;
                const open = record.runId === openRunId;
                return (
                  <Button variant="link" data-testid="ops-record-detail-toggle" onClick={() => setOpenRunId(open ? null : record.runId)}>
                    {open ? '收起' : '查看'}
                  </Button>
                );
              },
            },
          ]}
          footer={(
            <TablePager
              page={page}
              totalPages={totalPages}
              onPageChange={value => { setPage(Math.min(Math.max(1, value), totalPages)); setOpenRunId(null); }}
              summary={`共 ${total} 条记录${isFetching && !isLoading ? ' · 更新中…' : ''}`}
              testIds={{ prev: 'ops-records-prev', next: 'ops-records-next', info: 'ops-records-page', summary: 'ops-records-total' }}
            />
          )}
        />
      )}
    </div>
  );
}
