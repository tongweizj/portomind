// src/components/portfolio/Transactions.jsx
// TASK-044 R2：组合详情「交易记录」Tab —— 单个组合的流水维护主战场。
// 在此就地完成 新增 / 编辑 / 删除 / 导入，portfolioId 由路由 :id 锁定，不存在手选组合。
// 表格渲染收敛到唯一实现 TransactionTable（组合内不显示组合列）。
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { TransactionTable } from '../../components/TransactionTable';
import { TablePager } from '../../components/DataTable';
import { ROUTES } from '../../constants/routes';
import { PAIRED_LEG_ACTIONS, TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { colors } from '../../constants/design-tokens';
import { getApiErrorMessage } from '../../services/api.client';
import { useDeleteTransaction, usePortfolioTransactions } from '../../hooks/usePortfolioTransactions';
import { useBrokerageAccounts } from '../../hooks/useBrokerageAccounts';
import CashReconciliation from './CashReconciliation';
import { Banner, Button } from '../ui';

const TABLE_COLUMNS = ['date', 'symbol', 'action', 'assetType', 'quantity', 'price', 'source'];

const PAGE_SIZE = 20;

export default function Transactions() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [actionError, setActionError] = useState('');
  // TASK-094：来源列按 sourceAccountId 显示账户别名；失败时退化为「导入」，不影响流水展示
  const { data: sourceAccounts = [] } = useBrokerageAccounts();
  const transactionsQuery = usePortfolioTransactions(id, { page, pageSize: PAGE_SIZE });
  const deleteMutation = useDeleteTransaction();
  const result = transactionsQuery.data || { data: [], pagination: { page: 1, pageSize: PAGE_SIZE, total: 0 } };
  const loading = transactionsQuery.isLoading;
  const error = transactionsQuery.isError ? getApiErrorMessage(transactionsQuery.error, '加载交易失败') : '';

  // 删除末页最后一条后回退一页，避免停留在空页
  useEffect(() => {
    if (transactionsQuery.data && transactionsQuery.data.data.length === 0 && page > 1) setPage(value => value - 1);
  }, [transactionsQuery.data, page]);

  // 写路径始终经服务端（DELETE /transactions/:id），前端不做任何业务校验（AC10）
  const handleDelete = async (tx) => {
    // 决定 10：成对流水（换汇 / 证券划转）删除一端时服务端两端一起删除，先请用户确认
    if (PAIRED_LEG_ACTIONS.includes(tx.action) && tx.pairGroupId &&
        !window.confirm(`这是一笔${TRANSACTION_ACTION_LABELS[tx.action]}的一端，删除将同时删除另一端（可能在其他组合）。确定删除？`)) {
      return;
    }
    setActionError('');
    try {
      await deleteMutation.mutateAsync(tx._id);
    } catch (err) {
      setActionError(getApiErrorMessage(err, '删除交易失败'));
    }
  };

  const totalPages = Math.max(1, Math.ceil((result.pagination.total || 0) / (result.pagination.pageSize || PAGE_SIZE)));

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 style={{ fontSize: 18, fontWeight: 600, color: colors.textPrimary, margin: 0 }}>交易记录</h2>
          <p style={{ fontSize: 13, color: colors.textMuted, margin: '4px 0 0' }}>
            本组合内的交易流水，可直接新增、编辑、删除与导入。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button onClick={() => navigate(ROUTES.PORTFOLIO_TX_IMPORT(id))}>
            导入 CSV
          </Button>
          <Button variant="primary" onClick={() => navigate(ROUTES.PORTFOLIO_TX_NEW(id))}>
            新建交易
          </Button>
        </div>
      </div>

      {error && <Banner tone="danger">{error}</Banner>}
      {actionError && <Banner tone="danger">{actionError}</Banner>}

      {loading ? (
        <div className="rounded p-6 text-center text-sm" style={{ backgroundColor: colors.bgCard, color: colors.textMuted }}>
          数据加载中…
        </div>
      ) : result.data.length === 0 ? (
        <div className="rounded p-6 text-center text-sm" style={{ border: `1px dashed ${colors.border}`, color: colors.textMuted }}>
          本组合暂无交易记录，可点击「新建交易」或「导入 CSV」。
        </div>
      ) : (
        <TransactionTable
          transactions={result.data}
          columns={TABLE_COLUMNS}
          sourceAccounts={sourceAccounts}
          showPortfolio={false}
          onEdit={tx => navigate(ROUTES.PORTFOLIO_TX_EDIT(id, tx._id))}
          onDelete={handleDelete}
          footer={totalPages > 1 ? <TablePager page={page} totalPages={totalPages} onPageChange={setPage} /> : null}
        />
      )}


      <CashReconciliation portfolioId={id} sourceAccounts={sourceAccounts} />
    </section>
  );
}
