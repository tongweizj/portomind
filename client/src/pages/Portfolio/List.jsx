import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../../components/DataState';
import { DataTable } from '../../components/DataTable';
import { Button, Chip } from '../../components/ui';
import { useBrokerageAccounts } from '../../hooks/useBrokerageAccounts';
import { usePortfolios } from '../../hooks/usePortfolios';
import { ROUTES } from '../../constants/routes';
import { householdCurrencySymbol } from '../../utils/priceDisplay';
import { formatMoney } from '../../utils/ledgerDisplay';

function MarketValueCell({ stats }) {
  const buckets = Object.entries(stats?.marketValueByCurrency || {});
  if (!buckets.length) return <span className="text-[var(--muted)]">—</span>;
  return buckets.map(([currency, value], index) => (
    <span key={currency} className="whitespace-nowrap font-semibold tabular-nums">
      {index > 0 ? ' · ' : ''}{value == null ? `${currency} —` : `${householdCurrencySymbol(currency)}${formatMoney(value)}`}
    </span>
  ));
}

// 组合列表（v1.3.0）：四列表格，保留新建与「显示已归档」筛选。家庭级汇总在「家庭总览」。
export default function List() {
  const navigate = useNavigate();
  const [showArchived, setShowArchived] = useState(false);
  const { data: portfolios, isLoading, isError } = usePortfolios({ includeArchived: showArchived });
  const { data: accounts = [] } = useBrokerageAccounts();

  const portfolioList = portfolios || [];
  const archivedCount = portfolioList.filter(pf => pf.archived).length;
  const accountCounts = useMemo(() => {
    const counts = new Map();
    for (const account of accounts) {
      const key = account.portfolioId || 'unassigned';
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }, [accounts]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-4">
        <label className="flex cursor-pointer select-none items-center gap-2 text-sm text-[var(--ink2)]">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={event => setShowArchived(event.target.checked)}
            className="rounded border-gray-300"
          />
          显示已归档{showArchived && archivedCount > 0 ? `（${archivedCount}）` : ''}
        </label>
        <Button variant="primary" onClick={() => navigate(ROUTES.PORTFOLIO_NEW)}>新建组合</Button>
      </div>

      {isLoading ? <LoadingState />
        : isError ? <ErrorState>加载组合失败，请重试</ErrorState>
          : portfolioList.length === 0 ? (
            <EmptyState>{showArchived ? '暂无组合' : '暂无进行中的组合；已归档组合可打开「显示已归档」查看'}</EmptyState>
          ) : (
            <DataTable
              label="投资组合"
              rows={portfolioList}
              rowKey="_id"
              onRowClick={pf => navigate(ROUTES.PORTFOLIO_TAB(pf._id))}
              columns={[
                {
                  key: 'name',
                  title: '组合',
                  render: pf => (
                    <span className="inline-flex items-center gap-2">
                      <span className="font-semibold" style={{ color: 'var(--brand-ink)' }}>{pf.name}</span>
                      {pf.archived && <Chip>已归档</Chip>}
                    </span>
                  ),
                },
                { key: 'currency', title: '基础币种', nowrap: true, render: pf => pf.currency || '—' },
                {
                  key: 'accounts',
                  title: '券商账户',
                  nowrap: true,
                  render: pf => `${accountCounts.get(pf._id) || 0} 户`,
                },
                {
                  key: 'marketValue',
                  title: '最新市值',
                  align: 'right',
                  render: pf => <MarketValueCell stats={pf.stats} />,
                },
              ]}
            />
          )}
    </div>
  );
}
