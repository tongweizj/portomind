// #144 重抓全部启用资产：预览数量 → 确认（服务端固定名单）→ 轮询批次进度。
// 进度与逐资产结果在「采集记录」回查，刷新页面不丢失。
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useOpsTaskRun } from '../../hooks/useOpsTaskRun';
import { getApiErrorMessage } from '../../services/api.client';
import { previewHistoryRefetchBatch, submitHistoryRefetchBatch } from '../../services/history-refetch.service';
import { ASSET_VIEW_PARAM, ASSET_VIEW_RECORDS, LOG_TAB_ASSETS, LOG_TAB_PARAM } from '../../constants/logTabs';
import { colors } from '../../constants/design-tokens';
import { Button, Card } from '../ui';

const RESULT_LABELS = Object.freeze({
  RUNNING: '进行中',
  SUCCEEDED: '全部完成',
  PARTIAL: '部分资产失败或跳过',
  FAILED: '全部失败'
});

export default function RefetchAllControl() {
  const queryClient = useQueryClient();
  const preview = useMutation({ mutationFn: previewHistoryRefetchBatch });
  const submit = useMutation({
    mutationFn: submitHistoryRefetchBatch,
    onSuccess: () => {
      preview.reset();
      queryClient.invalidateQueries({ queryKey: ['ops-center-task-records'] });
    }
  });
  const runId = submit.data?.runId ?? preview.data?.activeRunId ?? null;
  const { run } = useOpsTaskRun(runId);
  const error = preview.error || submit.error;
  const confirming = Boolean(preview.data && !preview.data.activeRunId);

  return (
    <Card bodyClassName="flex flex-wrap items-center gap-3 text-sm" data-testid="ops-refetch-all">
      <strong style={{ color: colors.textSecondary }}>重抓所有启用资产</strong>
      <Button
        data-testid="ops-refetch-all-preview"
        disabled={preview.isPending || submit.isPending}
        onClick={() => { submit.reset(); preview.mutate(); }}
      >
        {preview.isPending ? '统计中…' : '预览'}
      </Button>
      {confirming && (
        <>
          <span data-testid="ops-refetch-all-count" style={{ color: colors.textSecondary }}>
            启用资产 {preview.data.assetCount} 只（与当前筛选和选中无关），确认后固定名单并抓取全部历史
          </span>
          <Button
            variant="primary"
            data-testid="ops-refetch-all-confirm"
            disabled={!preview.data.assetCount || submit.isPending}
            onClick={() => submit.mutate()}
          >
            确认重抓
          </Button>
          <Button onClick={() => preview.reset()}>取消</Button>
        </>
      )}
      {run && (
        <span data-testid="ops-refetch-all-progress" style={{ color: colors.textSecondary }}>
          {RESULT_LABELS[run.status] ?? run.status}
          {' · '}资产 {run.progress?.completed ?? 0} / {run.progress?.total ?? '—'}
          {' · '}
          <Link
            className="underline"
            to={`?${LOG_TAB_PARAM}=${LOG_TAB_ASSETS}&${ASSET_VIEW_PARAM}=${ASSET_VIEW_RECORDS}`}
          >
            在采集记录查看
          </Link>
        </span>
      )}
      {error && (
        <span role="alert" style={{ color: colors.statusBad }}>{getApiErrorMessage(error, '操作失败')}</span>
      )}
    </Card>
  );
}
