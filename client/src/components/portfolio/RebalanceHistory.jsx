// client/src/components/portfolio/RebalanceHistory.jsx
import { useCallback, useState, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router';
import { invalidateLedgerReadings } from '../../hooks/useBrokerageAccounts';
import { getHistory, markAdjusted, unmarkAdjusted } from '../../services/rebalance.service';
import { getApiErrorMessage } from '../../services/api.client';
import { EmptyState, ErrorState, LoadingState } from '../../components/DataState';
import { REBALANCE_MODE_LABELS, REBALANCE_STATUS_LABELS } from '../../constants/enums';
import { DataTable, TablePager } from '../DataTable';
import { isSuperseded } from '../../utils/rebalanceDisplay';
import { Banner, Button, Chip } from '../ui';

const STATUS_TONE = {
  EXECUTED: 'success',
  PENDING: 'warning',
  REVOKED: 'gray',
};

/** ISO 时间 → 「YYYY-MM-DD HH:mm」（本地时区）；无值显示「—」。 */
function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function RebalanceHistory() {
  const { id: portfolioId } = useParams();
  const queryClient = useQueryClient();
  const [records, setRecords] = useState([]);
  const [page, setPage] = useState(1);
  const [pageSize] = useState(20);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');

  const totalPages = Math.ceil(total / pageSize);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await getHistory(portfolioId, { page, pageSize });
      setRecords(res.data);
      setTotal(res.pagination.total);
    } catch (e) {
      console.error(e);
      setError('获取历史记录失败');
    } finally {
      setLoading(false);
    }
  }, [portfolioId, page, pageSize]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const changeStatus = async (change, recordId, fallback) => {
    setLoading(true);
    setActionError('');
    try {
      await change(recordId);
      invalidateLedgerReadings(queryClient);
    } catch (e) {
      setActionError(getApiErrorMessage(e, fallback));
    }
    // 失败也重读：记录可能已在别处标记
    await fetchData();
  };

  const COLUMNS = [
    { key: 'timestamp', title: '时间', nowrap: true, render: rec => formatTime(rec.timestamp), cellTitle: rec => `记录 ID：${rec._id}` },
    { key: 'mode', title: '触发方式', nowrap: true, render: rec => REBALANCE_MODE_LABELS[rec.mode] || rec.mode },
    { key: 'suggestions', title: '建议', align: 'right', render: rec => `${rec.suggestions.length} 笔` },
    { key: 'executedAt', title: '调仓时间', nowrap: true, render: rec => formatTime(rec.executedAt) },
    { key: 'executed', title: '历史执行交易', align: 'right', render: rec => rec.executedTransactionIds?.length || 0 },
    { key: 'reversal', title: '历史反向交易', align: 'right', render: rec => rec.reversalTransactionIds?.length || 0 },
    {
      key: 'status', title: '状态', nowrap: true,
      render: rec => (
        <Chip tone={STATUS_TONE[rec.status] || 'gray'}>
          {REBALANCE_STATUS_LABELS[rec.status] || rec.status}
        </Chip>
      ),
    },
    {
      key: 'actions', title: '操作', align: 'right', nowrap: true,
      render: rec => (
        <span className="space-x-2">
          {rec.status === 'PENDING' && !isSuperseded(rec, records) && (
            <Button size="sm" disabled={loading} onClick={() => changeStatus(markAdjusted, rec._id, '标记失败')}>标记为已调仓</Button>
          )}
          {rec.status === 'PENDING' && isSuperseded(rec, records) && <span className="text-xs text-gray-400">已被后续调仓取代</span>}
          {/* 停用前由系统写过交易的历史记录对应真实流水，只读 */}
          {rec.status === 'EXECUTED' && !rec.executedTransactionIds?.length && (
            <Button size="sm" disabled={loading} onClick={() => changeStatus(unmarkAdjusted, rec._id, '取消标记失败')}>取消标记</Button>
          )}
        </span>
      ),
    },
  ];

  return (
    <div className="p-4">
      <h2 className="text-base font-semibold">再平衡历史</h2>
      <p className="mb-4 text-sm text-gray-500">标记为已调仓只更新记录状态，不会记录任何交易；成交请在成员账户中录入或导入。</p>
      {actionError && <Banner tone="danger" className="mb-4">{actionError}</Banner>}

      {error ? <ErrorState /> : loading ? <LoadingState /> : records.length === 0 ? <EmptyState /> : (
        <DataTable
          columns={COLUMNS}
          rows={records}
          rowKey="_id"
          empty={null}
          footer={totalPages > 1
            ? <TablePager page={page} totalPages={totalPages} onPageChange={setPage} />
            : null}
        />
      )}
    </div>
  );
}
