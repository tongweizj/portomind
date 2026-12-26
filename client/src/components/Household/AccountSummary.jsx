// 「组合与券商账户」概要（v1.3.0）：组合标题 + 人民币小计/占比，下面是始终可见的账户列表行。
// 数据全部来自 /api/family/summary 的 portfolioContributions；账户行进入券商账户详情。
import { Link } from 'react-router';
import { ROUTES } from '../../constants/routes';
import { colors } from '../../constants/design-tokens';
import { brokerLabel } from '../../utils/brokerageAccountDisplay';
import { accountAmountText, groupSubtotalText, groupTitle } from '../../utils/householdDisplay';
import { EmptyState } from '../DataState';

function GroupSection({ group }) {
  const isPortfolio = Boolean(group.portfolioId);
  const title = groupTitle(group);
  return (
    <section aria-label={title} className="mb-4">
      <header className="mb-2 flex items-baseline justify-between gap-3 px-1">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-base font-semibold">
            {isPortfolio
              ? <Link to={ROUTES.PORTFOLIO_TAB(group.portfolioId)} style={{ color: colors.brandHover }}>{title}</Link>
              : title}
          </h2>
          <span className="whitespace-nowrap text-xs text-[var(--muted)]">{group.accountCount} 户</span>
        </div>
        <div className="flex shrink-0 items-baseline gap-2.5">
          <span className="text-base font-bold tabular-nums">{groupSubtotalText(group)}</span>
          <span className="min-w-[3ch] text-right text-[11px] tabular-nums text-[var(--muted)]">
            {group.ratio == null ? '—' : `${Number(group.ratio).toFixed(1)}%`}
          </span>
        </div>
      </header>
      <ul className="rounded-[11px] border border-[var(--border)] bg-white px-6" aria-label={`${title}的券商账户`}>
        {group.accounts.map(row => (
          <li key={row.accountId} className="border-t border-[var(--border)] first:border-t-0">
            <Link
              to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(row.accountId)}
              className="flex min-h-[56px] items-center justify-between gap-3 py-2 text-inherit no-underline hover:text-[var(--brand-ink)]"
            >
              <span className="grid min-w-0 gap-0.5">
                <strong className="truncate text-sm">{row.accountName || '未命名账户'}</strong>
                <span className="text-xs text-[var(--muted)]">{brokerLabel(row)}</span>
              </span>
              <strong className="whitespace-nowrap text-right text-sm font-semibold tabular-nums">{accountAmountText(row)}</strong>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function AccountSummary({ contributions }) {
  if (!contributions?.length) return <EmptyState />;
  return (
    <div className="mt-5">
      {contributions.map(group => <GroupSection key={group.portfolioId || 'unassigned'} group={group} />)}
    </div>
  );
}
