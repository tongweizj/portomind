// #142 历史页的全历史重抓：提交、进度、覆盖结果与旧价差异处理。
// 任务按价格代码回查，刷新或离开页面后可重新定位。
import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../../components/auth/authContext';
import { Banner, Button, Card, Chip } from '../../components/ui';
import { DataTable } from '../../components/DataTable';
import { getApiErrorMessage } from '../../services/api.client';
import {
  getHistoryRefetch,
  listPriceDifferences,
  resolvePriceDifference,
  retryHistoryRefetch,
  submitHistoryRefetch,
} from '../../services/history-refetch.service';

const ACTIVE = new Set(['QUEUED', 'RUNNING']);
const STATUS = {
  QUEUED: ['排队中', 'gray'],
  RUNNING: ['抓取中', 'brand'],
  SUCCEEDED: ['抓取完成', 'success'],
  PARTIAL: ['部分区间失败', 'warning'],
  FAILED: ['抓取失败', 'danger'],
};
const GAP_LABELS = {
  UPSTREAM_GAP: '上游覆盖不足',
  CALENDAR_UNVERIFIED: '待核对（日历资料不足）',
  PENDING_REVIEW: '待核对（价格差异）',
  FETCH_FAILED: '抓取失败区间',
};
// 周末只计数；其他休市原因列出日期。行情源未提供停牌信息。
const CLOSED_LABELS = {
  HOLIDAY: '节假日休市',
  ANNOUNCED_CLOSURE: '公告休市',
  MANUAL: '人工登记休市',
  PRE_LAUNCH: '市场开业前',
};
const REASONS = {
  UNKNOWN_SOURCE: '旧价来源不明',
  SAME_DAY_CONFLICT: '同日多条价格',
  CURRENCY_MISMATCH: '币种不符',
  OVERWRITE_DISABLED: '覆盖开关未启用',
};

const rangeText = ({ from, to }) => (from === to ? from : `${from} 至 ${to}`);
const rangesText = ({ count, ranges, truncated }) =>
  `${count} 天：${ranges.map(rangeText).join('、')}${truncated ? ' 等' : ''}`;

function Coverage({ coverage }) {
  const { gaps, pendingPublication } = coverage;
  return (
    <ul className="space-y-1 text-sm">
      <li>
        实际起止：{coverage.actualFrom ? `${coverage.actualFrom} 至 ${coverage.actualTo}` : '无价格'}
        {!coverage.startVerified && <Chip tone="warning" className="ml-2">起点未验证</Chip>}
      </li>
      <li>
        待处理价格差异：{coverage.pendingDifferenceCount}；区间内已知休市日：{coverage.knownClosedDays}
        {coverage.closed?.WEEKEND && `（其中周末 ${coverage.closed.WEEKEND.count} 天）`}
      </li>
      {Object.entries(coverage.closed ?? {}).filter(([reason]) => reason !== 'WEEKEND').map(([reason, dates]) => (
        <li key={reason}>{CLOSED_LABELS[reason] ?? reason}：{rangesText(dates)}</li>
      ))}
      {pendingPublication.count > 0 && <li>待发布：{rangesText(pendingPublication)}</li>}
      {Object.entries(gaps).filter(([, gap]) => gap.count > 0).map(([key, gap]) => (
        <li key={key}>{GAP_LABELS[key] ?? key}：{rangesText(gap)}</li>
      ))}
    </ul>
  );
}

function JobResult({ job }) {
  const [label, tone] = STATUS[job.status] ?? [job.status, 'gray'];
  const { counts, progress } = job;
  return (
    <div className="space-y-2">
      <p className="text-sm">
        <Chip tone={tone}>{label}</Chip>
        <span className="ml-2">
          请求区间 {job.from} 至 {job.to}；分段 {progress.completed}/{progress.total}
        </span>
      </p>
      <p className="text-sm">
        新增 {counts.inserted}，修改 {counts.updated}，未变 {counts.unchanged}，保留旧价 {counts.retained}
      </p>
      {job.error && <p className="text-sm text-red-500">{job.error.message}</p>}
      {job.failedRanges.map(range => (
        <p key={range.from} className="text-sm text-red-500">{rangeText(range)}：{range.message}</p>
      ))}
      {job.coverage && <Coverage coverage={job.coverage} />}
      <p className="text-xs text-gray-500">任务号 {job.jobId}</p>
    </div>
  );
}

export default function HistoryRefetchPanel({ symbol, onPricesChanged }) {
  const { isAdmin } = useAuth();
  const queryClient = useQueryClient();
  const jobKey = ['history-refetch', symbol];
  const differenceKey = ['price-differences', symbol];

  const located = useQuery({
    queryKey: jobKey,
    queryFn: () => getHistoryRefetch(symbol),
    retry: false,
    refetchInterval: query => (ACTIVE.has(query.state.data?.job?.status) ? 3000 : false),
  });
  const differences = useQuery({ queryKey: differenceKey, queryFn: () => listPriceDifferences(symbol), retry: false });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: jobKey });
    queryClient.invalidateQueries({ queryKey: differenceKey });
  };
  const submit = useMutation({ mutationFn: submitHistoryRefetch, onSettled: refresh });
  const retry = useMutation({ mutationFn: retryHistoryRefetch, onSettled: refresh });
  const resolve = useMutation({
    mutationFn: ({ id, ...body }) => resolvePriceDifference(id, body),
    onSuccess: () => onPricesChanged?.(),
    onSettled: refresh,
  });

  const job = located.data?.job;
  const status = job?.status;
  const previousStatus = useRef(status);
  useEffect(() => {
    // 任务由进行中转为结束时，价格与差异已更新。
    const finished = ACTIVE.has(previousStatus.current) && status && !ACTIVE.has(status);
    previousStatus.current = status;
    if (!finished) return;
    queryClient.invalidateQueries({ queryKey: ['price-differences', symbol] });
    onPricesChanged?.();
  }, [status, symbol, queryClient, onPricesChanged]);

  // 代码未关联资产时不提供重抓入口。
  if (located.error?.status === 404) return null;

  const error = located.error || differences.error || submit.error || retry.error || resolve.error;
  const rows = differences.data ?? [];

  return (
    <Card
      title="全历史重抓"
      extra={isAdmin && located.data && (
        <div className="flex gap-2">
          {job && !ACTIVE.has(job.status) && job.failedRanges.length > 0 && (
            <Button size="sm" disabled={retry.isPending} onClick={() => retry.mutate(job.jobId)}>重试失败区间</Button>
          )}
          <Button
            size="sm"
            variant="primary"
            disabled={submit.isPending || ACTIVE.has(job?.status)}
            onClick={() => submit.mutate(located.data.assetId)}
          >
            全历史重抓
          </Button>
        </div>
      )}
    >
      <div className="space-y-3">
        {error && <Banner tone="danger">{getApiErrorMessage(error, '操作失败')}</Banner>}
        {job ? <JobResult job={job} /> : <p className="text-sm text-gray-500">尚未执行过全历史重抓。</p>}
        {rows.length > 0 && (
          <DataTable
            columns={[
              { key: 'businessDay', title: '日期', nowrap: true },
              { key: 'currentPrice', title: '旧值', align: 'right', render: row => row.currentPrice ?? '—' },
              { key: 'incomingPrice', title: '抓取值', align: 'right' },
              { key: 'reason', title: '原因', render: row => REASONS[row.reason] ?? row.reason },
              ...(isAdmin ? [{
                key: 'actions',
                title: '处理',
                render: row => (
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      disabled={resolve.isPending || row.reason === 'CURRENCY_MISMATCH'}
                      onClick={() => resolve.mutate({ id: row.id, action: 'ADOPT', expectedPrice: row.currentPrice })}
                    >
                      采用抓取价
                    </Button>
                    <Button
                      size="sm"
                      disabled={resolve.isPending}
                      onClick={() => resolve.mutate({ id: row.id, action: 'KEEP_AND_LOCK', expectedPrice: row.currentPrice })}
                    >
                      保留并锁定
                    </Button>
                  </div>
                ),
              }] : []),
            ]}
            rows={rows}
            rowKey="id"
          />
        )}
      </div>
    </Card>
  );
}
