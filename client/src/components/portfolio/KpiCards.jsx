// 组合详情摘要（v1.3.0）：白色 Hero + 三格摘要。保留原币种分行，跨币种不合计（规则 10）。
import { useParams } from 'react-router';
import { colors, fontStack } from '../../constants/design-tokens';
import { usePortfolioOverview } from '../../hooks/usePortfolioMembers';
import { useBrokerageAccounts } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { formatMoney } from '../../utils/ledgerDisplay';
import { Banner } from '../ui';

const toneOf = value => (value == null ? colors.textPrimary : value >= 0 ? colors.up : colors.down);
const pctText = pct => (pct == null ? '' : `（${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%）`);

function CurrencyLines({ rows, emptyText, render }) {
  if (!rows.length) return <span className="text-[var(--muted)]">{emptyText}</span>;
  return rows.map((row, index) => (
    <span key={row.currency || index} className="block" style={{ color: render.color?.(row), fontVariantNumeric: 'tabular-nums' }}>
      {row.currency ? `${row.currency} ` : ''}{render.text(row)}
    </span>
  ));
}

export default function KpiCards() {
  const { id: portfolioId } = useParams();
  const { data, isError, error } = usePortfolioOverview(portfolioId);
  const { data: accounts = [] } = useBrokerageAccounts();
  const aliases = new Map(accounts.map(account => [account.id, account.alias]));

  const totals = data?.totals ?? [];
  const cash = data?.cash.currencies ?? [];

  return (
    <div className="mb-4 space-y-3">
      {isError && <Banner tone="danger">{getApiErrorMessage(error, '加载组合概览失败')}</Banner>}
      {data?.issues.length > 0 && (
        <Banner tone="warning" title="以下标的的流水无法推算出持仓，相关币种合计不给出">
          <ul className="list-disc pl-5">
            {data.issues.map(issue => (
              <li key={`${issue.accountId}-${issue.symbol}-${issue.currency}`}>{aliases.get(issue.accountId) ?? '成员账户'} · {issue.symbol}：{issue.message}</li>
            ))}
          </ul>
        </Banner>
      )}
      <section aria-label="组合最新市值" className="rounded-[11px] border border-[var(--border)] bg-white px-6 py-5" style={{ fontFamily: fontStack.sans }}>
        <div className="grid gap-x-12 gap-y-4 md:grid-cols-[minmax(0,1fr)_minmax(320px,1fr)] md:items-center">
          <div>
            <div className="text-[clamp(30px,3.4vw,44px)] font-bold leading-[1.15] tracking-[-0.04em]">
              <CurrencyLines
                rows={totals}
                emptyText="—"
                render={{ text: row => formatMoney(row.marketValue) }}
              />
            </div>
            <p className="mt-1 text-xs text-[var(--muted)]">持仓总市值（按币种原币展示，不跨币种合计）</p>
          </div>
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3 md:border-l md:border-[var(--border)] md:pl-6">
            <div>
              <dt className="text-xs font-semibold text-[var(--ink2)]">未实现盈亏</dt>
              <dd className="mt-1 text-base font-bold">
                <CurrencyLines
                  rows={totals}
                  emptyText="—"
                  render={{ text: row => `${formatMoney(row.unrealizedPnl)}${pctText(row.unrealizedPct)}`, color: row => toneOf(row.unrealizedPnl) }}
                />
              </dd>
            </div>
            <div>
              <dt className="text-xs font-semibold text-[var(--ink2)]">现金</dt>
              <dd className="mt-1 text-base font-bold">
                <CurrencyLines
                  rows={cash}
                  emptyText="—"
                  render={{ text: row => formatMoney(row.balance) }}
                />
              </dd>
              {cash.some(row => row.missing.length > 0) && (
                <p className="mt-1 text-[11px]" style={{ color: colors.warnText }}>部分流水缺现金金额或结算日，详见成员账户的「现金」</p>
              )}
            </div>
            <div>
              <dt className="text-xs font-semibold text-[var(--ink2)]">持有资产</dt>
              <dd className="mt-1 text-base font-bold tabular-nums">{data ? `${data.positionCount} 项` : '—'}</dd>
            </div>
          </dl>
        </div>
      </section>
    </div>
  );
}
