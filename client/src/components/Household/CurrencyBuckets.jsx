// 家庭币种分桶（TASK-050 R8 / AC9）—— 纯展示组件，数据由 pages/FamilyOverview.jsx 统一取一次。
import { CURRENCY_LABELS } from '../../constants/enums';
import { colors } from '../../constants/design-tokens';
import { formatCny, formatCurrencyAmount } from '../../utils/priceDisplay';
import { Card } from '../ui';

// 展示顺序：外币在前、人民币在后（沿用搬移前的既有顺序）；其余币种排在最后，不隐藏。
const BUCKET_ORDER = ['USD', 'CAD', 'CNY', 'HKD'];

/** 未能计入的部分在卡片上就地说明；具体账户与标的见页面的缺项提示。 */
function gapText(currency, bucket, missing) {
  if (bucket.amount === null) return '持仓或现金无法计算';
  const notes = [];
  if (bucket.rate === null) notes.push(`缺少 ${currency} 汇率，无法折算`);
  const unvalued = missing.filter(item => item.currency === currency && item.code === 'VALUE_MISSING').length;
  if (unvalued) notes.push(`未含 ${unvalued} 个无法估值的账户`);
  return notes.join('；');
}

export default function CurrencyBuckets({ buckets, missing }) {
  const others = Object.keys(buckets).filter(currency => !BUCKET_ORDER.includes(currency)).sort();
  const items = [...BUCKET_ORDER, ...others]
    .filter(currency => buckets[currency])
    .map(currency => ({ currency, bucket: buckets[currency], gap: gapText(currency, buckets[currency], missing) }));

  if (items.length === 0) return <p className="text-sm text-gray-500">暂无资产分桶数据</p>;

  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
      {items.map(({ currency, bucket, gap }) => (
        <Card key={currency}>
          <p className="text-sm text-gray-500">
            {CURRENCY_LABELS[currency] || currency}（{currency}）
          </p>
          <p className="text-lg font-semibold text-gray-800 mt-1">{formatCurrencyAmount(bucket.amount, currency)}</p>
          <p className="text-sm text-gray-500 mt-1">{formatCny(bucket.cnyValue)}</p>
          {currency !== 'CNY' && bucket.rate != null && (
            <p className="text-xs text-gray-400 mt-1">1 {currency} ≈ ¥{Number(bucket.rate).toFixed(4)}</p>
          )}
          {gap && <p className="text-xs mt-1" style={{ color: colors.warnText }}>{gap}</p>}
        </Card>
      ))}
    </div>
  );
}
