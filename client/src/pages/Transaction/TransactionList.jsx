// src/pages/Transaction/TransactionList.jsx
// TASK-044 R3 / OQ5：「全部交易」：全部券商账户的流水，含未分配账户（**只读**）。
// 由原顶层「交易记录」列表改造复用（文件名保留）：删内联 <table>、删「导入/创建」入口，
// 渲染收敛到唯一实现 TransactionTable。组合 / 券商账户 / 标的筛选取交集，由服务端分页（TASK-122）。
// 写入与导入都在券商账户中进行（TASK-118 / TASK-119）。组合筛选与组合列按账户当前归属。
import { useEffect, useState } from 'react';
import { TransactionTable } from '../../components/TransactionTable';
import { TablePager } from '../../components/DataTable';
import { colors } from '../../constants/design-tokens';
import { useBrokerageAccounts } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { getPortfolios } from '../../services/portfolio.service';
import { getTransactions } from '../../services/transaction.service';
import { portfolioText } from '../../utils/brokerageAccountDisplay';
import { Banner, Button, Card, Input, Select } from '../../components/ui';

const TABLE_COLUMNS = ['date', 'symbol', 'action', 'assetType', 'quantity', 'price', 'portfolio', 'account'];
const EMPTY_FILTERS = { portfolioId: '', sourceAccountId: '', symbol: '' };
const PAGE_SIZE = 20;

export default function TransactionList() {
  const [transactions, setTransactions] = useState([]);
  const { data: sourceAccounts = [] } = useBrokerageAccounts();
  const [portfolios, setPortfolios] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, pageSize: PAGE_SIZE, total: 0 });
  const [page, setPage] = useState(1);
  // draft = 输入中的筛选条件；filters = 已生效的条件（提交后才查询，避免逐字请求）
  const [draft, setDraft] = useState(EMPTY_FILTERS);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    getPortfolios()
      .then(data => { if (active) setPortfolios(data); })
      .catch(() => { if (active) setPortfolios([]); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    getTransactions({
      page,
      pageSize: PAGE_SIZE,
      portfolioId: filters.portfolioId || undefined,
      sourceAccountId: filters.sourceAccountId || undefined,
      symbol: filters.symbol || undefined,
    })
      .then(result => {
        if (!active) return;
        setTransactions(result.data);
        setPagination(result.pagination || { page, pageSize: PAGE_SIZE, total: result.data.length });
      })
      .catch(err => {
        if (!active) return;
        // 旧行不对应当前的筛选与页码，不能留在界面上
        setTransactions([]);
        setPagination({ page, pageSize: PAGE_SIZE, total: 0 });
        setError(getApiErrorMessage(err, '加载交易失败'));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [page, filters]);

  const applyFilters = (event) => {
    event.preventDefault();
    setPage(1);
    setFilters({ ...draft, symbol: draft.symbol.trim() });
  };

  const resetFilters = () => {
    setDraft(EMPTY_FILTERS);
    setPage(1);
    setFilters(EMPTY_FILTERS);
  };

  const pageSize = pagination.pageSize || PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil((pagination.total || 0) / pageSize));
  const filtered = Object.values(filters).some(Boolean);

  return (
    <section className="space-y-4">
      <div>
        <p style={{ fontSize: 13, color: colors.textSecondary, margin: 0 }}>
          全部券商账户的交易流水，含未分配账户；组合按账户当前归属显示与筛选。新增、编辑、删除与导入请进入对应的券商账户。
        </p>
      </div>

      <Card as="form" onSubmit={applyFilters} bodyClassName="flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="filter-portfolio" className="mb-1 block text-xs" style={{ color: colors.textSecondary }}>组合</label>
          <Select
            id="filter-portfolio"
            value={draft.portfolioId}
            onChange={event => setDraft(prev => ({ ...prev, portfolioId: event.target.value }))}
            style={{ minWidth: 200 }}
          >
            <option value="">全部组合</option>
            {portfolios.map(pf => (
              <option key={pf._id} value={pf._id}>{pf.name}</option>
            ))}
          </Select>
        </div>
        <div>
          <label htmlFor="filter-account" className="mb-1 block text-xs" style={{ color: colors.textSecondary }}>券商账户</label>
          <Select
            id="filter-account"
            value={draft.sourceAccountId}
            onChange={event => setDraft(prev => ({ ...prev, sourceAccountId: event.target.value }))}
            style={{ minWidth: 200 }}
          >
            <option value="">全部账户</option>
            {sourceAccounts.map(account => (
              <option key={account.id} value={account.id}>{account.alias}（{portfolioText(account)}）</option>
            ))}
          </Select>
        </div>
        <div>
          <label htmlFor="filter-symbol" className="mb-1 block text-xs" style={{ color: colors.textSecondary }}>资产代码</label>
          <Input
            id="filter-symbol"
            value={draft.symbol}
            onChange={event => setDraft(prev => ({ ...prev, symbol: event.target.value }))}
            placeholder="如 VOO / 000001"
            style={{ minWidth: 180 }}
          />
        </div>
        <Button type="submit" variant="primary">
          查询
        </Button>
        {filtered && (
          <Button onClick={resetFilters}>
            重置
          </Button>
        )}
      </Card>

      {error && <Banner tone="danger">{error}</Banner>}

      {loading ? (
        <div className="rounded p-6 text-center text-sm" style={{ backgroundColor: colors.bgCard, color: colors.textMuted }}>
          数据加载中…
        </div>
      ) : error ? null : transactions.length === 0 ? (
        <div className="rounded p-6 text-center text-sm" style={{ border: `1px dashed ${colors.border}`, color: colors.textMuted }}>
          {filtered ? '当前筛选条件下没有交易记录。' : '暂无交易记录。'}
        </div>
      ) : (
        <TransactionTable
          transactions={transactions}
          columns={TABLE_COLUMNS}
          sourceAccounts={sourceAccounts}
          showPortfolio
          footer={totalPages > 1 ? <TablePager page={page} totalPages={totalPages} onPageChange={setPage} /> : null}
        />
      )}

    </section>
  );
}
