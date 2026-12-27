// 家庭总资产（RMB 折算）—— v1.3.0 白色 Hero：金额 / 数据时点 / 本次估值问题内联展开 / 各币种原币余额。
import { useState } from 'react';
import { Link } from 'react-router';
import { ROUTES } from '../../constants/routes';
import { formatCurrencyAmount } from '../../utils/priceDisplay';
import { formatCnyFixed, fxRateBasisLines, missingReasonText } from '../../utils/householdDisplay';
import { colors } from '../../constants/design-tokens';
import { formatMoney } from '../../utils/ledgerDisplay';
import { stalePriceText } from '../../utils/priceFreshness';

const SUBTOTAL_ORDER = ['USD', 'CAD', 'CNY', 'HKD'];

function sortedCurrencies(buckets) {
  const keys = Object.keys(buckets || {});
  return keys.sort((a, b) => {
    const ai = SUBTOTAL_ORDER.indexOf(a);
    const bi = SUBTOTAL_ORDER.indexOf(b);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.localeCompare(b);
  });
}

export default function TotalAssetsCard({ summary }) {
  const [open, setOpen] = useState(false);
  const missing = summary.missing || [];
  const stale = summary.stalePrices || [];
  const negative = summary.negativeCash || [];
  const issueCount = missing.length + stale.length + negative.length;
  const currencies = sortedCurrencies(summary.buckets);
  const fxLines = fxRateBasisLines(summary.fxRateQuotes);
  const asOfDate = new Date(summary.asOf).toLocaleDateString('en-CA');

  const rowClass = 'flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b py-2 text-[13px] last:border-0';
  const linkClass = 'font-semibold underline';

  return (
    <section aria-label="家庭总资产" className="rounded-[11px] border border-[var(--border)] bg-white p-6">
      <div className="grid items-start gap-x-3 gap-y-1" style={{ gridTemplateColumns: 'minmax(0, 1fr) auto' }}>
        <p className="text-[clamp(32px,4vw,56px)] font-bold leading-[1.12] tracking-[-0.055em] tabular-nums">
          {formatCnyFixed(summary.totalCny)}
        </p>
        {issueCount > 0 ? (
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-[5px] px-2 py-1 text-xs font-semibold"
            style={{ backgroundColor: 'var(--warn-bg)', color: 'var(--warn-t)' }}
            aria-expanded={open}
            aria-controls="valuation-issues"
            onClick={() => setOpen(value => !value)}
          >
            {missing.length > 0 ? '估值不完整' : `${issueCount} 项待核对`}
            <span aria-hidden="true" style={{ display: 'inline-block', transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }}>›</span>
          </button>
        ) : null}
        <time dateTime={asOfDate} className="text-[13px] text-[var(--muted)]" style={{ gridColumn: '1 / -1' }}>{asOfDate}</time>
      </div>

      {open && issueCount > 0 && (
        <div id="valuation-issues" className="mt-4 rounded-lg border px-4 pb-2 pt-1" style={{ backgroundColor: '#fffaf0', borderColor: '#f1dfb8' }}>
          <ul>
            {missing.map(item => (
              <li key={`missing-${item.accountId}-${item.currency}`} className={rowClass} style={{ borderColor: '#f1dfb8' }}>
                <strong style={{ color: 'var(--warn-t)' }}>估值缺项</strong>
                <span className="min-w-0 flex-1">{item.accountName} · {item.currency}：{missingReasonText(item).join('、') || '估值依据不完整'}</span>
                <span className="flex shrink-0 gap-3">
                  {(item.symbols || []).slice(0, 2).map(row => (
                    <Link key={row.symbol} to={ROUTES.PRICE_HISTORY(row.symbol)} className={linkClass}>查看 {row.symbol}</Link>
                  ))}
                  <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(item.accountId)} className={linkClass}>查看账户</Link>
                </span>
              </li>
            ))}
            {stale.map(item => (
              <li key={`stale-${item.accountId ?? ''}-${item.symbol}`} className={rowClass} style={{ borderColor: '#f1dfb8' }}>
                <strong style={{ color: 'var(--warn-t)' }}>过期行情</strong>
                <span className="min-w-0 flex-1">{stalePriceText(item)}</span>
                <span className="flex shrink-0 gap-3">
                  <Link to={ROUTES.PRICE_HISTORY(item.symbol)} className={linkClass}>查看价格</Link>
                  {item.accountId && <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(item.accountId)} className={linkClass}>查看账户</Link>}
                </span>
              </li>
            ))}
            {negative.map(item => (
              <li key={`negative-${item.accountId}-${item.currency}`} className={rowClass} style={{ borderColor: '#f1dfb8' }}>
                <strong style={{ color: 'var(--warn-t)' }}>负现金</strong>
                <span className="min-w-0 flex-1">{item.accountName} · {item.currency}：{formatCurrencyAmount(item.amount, item.currency)}</span>
                <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(item.accountId)} className={linkClass}>查看账户</Link>
              </li>
            ))}
          </ul>
          <Link to={ROUTES.REMINDERS('assets')} className="mt-1 inline-block text-[13px] font-semibold" style={{ color: 'var(--brand-ink)' }}>
            在提醒页查看全部
          </Link>
        </div>
      )}

      {fxLines.length > 0 && (
        <div
          data-testid="overview-fx-quotes"
          className="mt-5 border-t pt-3 text-xs"
          style={{ borderColor: colors.border, color: colors.textMuted }}
        >
          <p className="font-semibold" style={{ color: colors.textSecondary }}>参考汇率依据</p>
          <ul className="mt-1 space-y-1">
            {fxLines.map(line => <li key={line.currency}>{line.text}</li>)}
          </ul>
        </div>
      )}

      {currencies.length > 0 && (
        <dl
          className="mt-5 grid gap-3 border-t pt-4"
          style={{ borderColor: 'var(--border)', gridTemplateColumns: `repeat(${currencies.length}, minmax(0, 1fr))` }}
          aria-label="各币种原币金额"
        >
          {currencies.map((currency, index) => {
            const bucket = summary.buckets[currency];
            return (
              <div key={currency} style={{ borderLeft: index > 0 ? '1px solid var(--border)' : undefined, paddingLeft: index > 0 ? 14 : undefined }}>
                <dt className="text-xs text-[var(--muted)]">{currency}</dt>
                <dd className="mt-1 whitespace-nowrap text-[15px] font-semibold tabular-nums">
                  {bucket?.amount == null ? '—' : formatMoney(bucket.amount)}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </section>
  );
}
