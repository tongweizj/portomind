// 家庭总资产（RMB 折算）—— 纯展示组件，只在「家庭总览」使用（TASK-122）。
import { Link } from 'react-router';
import { ROUTES } from '../../constants/routes';
import { formatCny, formatCurrencyAmount } from '../../utils/priceDisplay';

/** 币种展示顺序：CNY → USD → CAD → HKD，其余字母序（AC-07）。 */
const SUBTOTAL_ORDER = ['CNY', 'USD', 'CAD', 'HKD'];

function formatSubtotal(buckets) {
  if (!buckets || Object.keys(buckets).length === 0) return null;
  const keys = Object.keys(buckets).sort((a, b) => {
    const ai = SUBTOTAL_ORDER.indexOf(a);
    const bi = SUBTOTAL_ORDER.indexOf(b);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.localeCompare(b);
  });
  return keys.map(k => {
    const amount = buckets[k]?.amount;
    if (amount == null) return `${k} —`;
    return formatCurrencyAmount(amount, k);
  }).join(' · ');
}

export default function TotalAssetsCard({ summary }) {
  const subtotal = formatSubtotal(summary.buckets);
  return (
    <section
      aria-label="家庭总资产"
      className="rounded-2xl bg-gradient-to-r from-blue-600 to-indigo-600 p-6 text-white shadow-lg"
    >
      <p className="text-blue-100 text-sm">家庭总资产（持仓市值 + 现金，RMB 折算）</p>
      <div className="flex flex-wrap items-center gap-3 mt-1">
        <p className="text-4xl font-bold">{formatCny(summary.totalCny)}</p>
        {summary.missing.length > 0 && (
          <Link
            to={ROUTES.REMINDERS('assets')}
            className="rounded-md px-2.5 py-1 text-xs font-semibold no-underline"
            style={{ backgroundColor: 'rgba(255,246,231,.95)', color: 'var(--warn-text, #875000)' }}
          >
            估值不完整 ›
          </Link>
        )}
      </div>
      {subtotal && <p className="text-blue-100 text-sm mt-1">{subtotal}</p>}
      <p className="text-blue-200 text-xs mt-2">
        数据时点：{new Date(summary.asOf).toLocaleString('zh-CN')}
        {summary.missing.length > 0 && ' · 不含下列无法估值或折算的部分'}
      </p>
    </section>
  );
}
