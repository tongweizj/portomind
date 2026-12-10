// client/src/components/portfolio/RebalanceHistory.jsx
import { useCallback, useContext, useState, useEffect } from 'react';
import { useParams } from 'react-router';
import { getHistory, revoke, reexecute } from '../../services/rebalance.service';
import { getApiErrorMessage } from '../../services/api.client';
import { EmptyState, ErrorState, LoadingState } from '../../components/DataState';
import { REBALANCE_MODE_LABELS, REBALANCE_STATUS_LABELS } from '../../constants/enums';
import { DataTable, TablePager } from '../DataTable';
import { RebalanceTabContext } from './rebalanceTabContext';
import { Button, Chip } from '../ui';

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
  const { switchSubTab } = useContext(RebalanceTabContext);
  const [records, setRecords] = useState([]);
  const [page, setPage] = useState(1);
  const [pageSize] = useState(20);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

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

  const handleRevoke = async (recordId) => {
    if (!window.confirm('确定要撤销此操作吗？')) return;
    setLoading(true);
    try {
      await revoke(recordId);
      fetchData();
    } catch (e) {
      console.error(e);
      setError(getApiErrorMessage(e, '撤销失败'));
    } finally {
      setLoading(false);
    }
  };

  const handleReexecute = async (recordId) => {
    setLoading(true);
    try {
      await reexecute(recordId);
      switchSubTab('suggestions');
    } catch (e) {
      console.error(e);
      setError('重做失败');
    } finally {
      setLoading(false);
    }
  };

  const COLUMNS = [
    { key: 'timestamp', title: '时间', nowrap: true, render: rec => formatTime(rec.timestamp), cellTitle: rec => `记录 ID：${rec._id}` },
    { key: 'mode', title: '触发方式', nowrap: true, render: rec => REBALANCE_MODE_LABELS[rec.mode] || rec.mode },
    { key: 'suggestions', title: '建议', align: 'right', render: rec => `${rec.suggestions.length} 笔` },
    { key: 'executed', title: '执行交易', align: 'right', render: rec => rec.executedTransactionIds?.length || 0 },
    { key: 'reversal', title: '反向交易', align: 'right', render: rec => rec.reversalTransactionIds?.length || 0 },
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
          <Button size="sm"
            onClick={() => handleRevoke(rec._id)}
            disabled={rec.status !== 'EXECUTED'}
          >撤销</Button>
          <Button size="sm"
            onClick={() => handleReexecute(rec._id)}
            disabled={rec.status !== 'REVOKED'}
          >重新生成待确认</Button>
        </span>
      ),
    },
  ];

  return (
    <div className="p-4">
      <h2 className="text-base font-semibold mb-4">再平衡历史</h2>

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
