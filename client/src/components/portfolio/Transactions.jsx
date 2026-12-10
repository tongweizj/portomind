// src/components/portfolio/Transactions.jsx
// 组合详情「交易记录」Tab：只读流水与 CSV 导入。新增 / 编辑 / 删除在券商账户中进行（TASK-118）。
// 表格渲染收敛到唯一实现 TransactionTable（组合内不显示组合列）。
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { TransactionTable } from '../../components/TransactionTable';
import { TablePager } from '../../components/DataTable';
import { ROUTES } from '../../constants/routes';
import { colors } from '../../constants/design-tokens';
import { getApiErrorMessage } from '../../services/api.client';
import { usePortfolioTransactions } from '../../hooks/usePortfolioTransactions';
import { useBrokerageAccounts } from '../../hooks/useBrokerageAccounts';
import PortfolioAccountGuide from '../brokerageAccount/PortfolioAccountGuide';
import CashReconciliation from './CashReconciliation';
import { Banner, Button } from '../ui';

const TABLE_COLUMNS = ['date', 'symbol', 'action', 'assetType', 'quantity', 'price', 'account', 'source'];

const PAGE_SIZE = 20;

export default function Transactions() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  // TASK-094：来源列按 sourceAccountId 显示账户别名；失败时退化为「导入」，不影响流水展示
  const { data: sourceAccounts = [] } = useBrokerageAccounts();
  const transactionsQuery = usePortfolioTransactions(id, { page, pageSize: PAGE_SIZE });
  const result = transactionsQuery.data || { data: [], pagination: { page: 1, pageSize: PAGE_SIZE, total: 0 } };
  const loading = transactionsQuery.isLoading;
  const error = transactionsQuery.isError ? getApiErrorMessage(transactionsQuery.error, '加载交易失败') : '';

  // 流水减少后当前页可能已不存在，回退一页
  useEffect(() => {
    if (transactionsQuery.data && transactionsQuery.data.data.length === 0 && page > 1) setPage(value => value - 1);
  }, [transactionsQuery.data, page]);

  const totalPages = Math.max(1, Math.ceil((result.pagination.total || 0) / (result.pagination.pageSize || PAGE_SIZE)));

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 style={{ fontSize: 18, fontWeight: 600, color: colors.textPrimary, margin: 0 }}>交易记录</h2>
          <p style={{ fontSize: 13, color: colors.textMuted, margin: '4px 0 0' }}>
            本组合内的交易流水与 CSV 导入。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button onClick={() => navigate(ROUTES.PORTFOLIO_TX_IMPORT(id))}>
            导入 CSV
          </Button>
        </div>
      </div>

      <PortfolioAccountGuide portfolioId={id} />
      {error && <Banner tone="danger">{error}</Banner>}

      {loading ? (
        <div className="rounded p-6 text-center text-sm" style={{ backgroundColor: colors.bgCard, color: colors.textMuted }}>
          数据加载中…
        </div>
      ) : result.data.length === 0 ? (
        <div className="rounded p-6 text-center text-sm" style={{ border: `1px dashed ${colors.border}`, color: colors.textMuted }}>
          本组合暂无交易记录，可进入券商账户新增流水，或导入 CSV。
        </div>
      ) : (
        <TransactionTable
          transactions={result.data}
          columns={TABLE_COLUMNS}
          sourceAccounts={sourceAccounts}
          showPortfolio={false}
          footer={totalPages > 1 ? <TablePager page={page} totalPages={totalPages} onPageChange={setPage} /> : null}
        />
      )}

      <CashReconciliation accounts={sourceAccounts.filter(account => account.portfolioId === id || account.portfolioIds?.includes(id))} />
    </section>
  );
}
