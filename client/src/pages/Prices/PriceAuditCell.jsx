// 手工价的录入人与更正记录（#141）。
import { priceSourceLabel } from './priceSource';

const timeText = value => (value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—');

export default function PriceAuditCell({ row }) {
  const corrections = row.corrections || [];
  if (corrections.length === 0) {
    return row.source === 'MANUAL' && row.updatedBy
      ? <span data-testid="price-audit">{row.updatedBy.username} 录入于 {timeText(row.updatedAt)}</span>
      : '—';
  }
  return (
    <details data-testid="price-audit">
      <summary className="cursor-pointer">更正 {corrections.length} 次</summary>
      <ul className="text-xs">
        {[...corrections].reverse().map(item => (
          <li key={item.at}>
            原价 {item.previousPrice}（{priceSourceLabel(item.previousSource)}），{item.by?.username || '—'} 修改于 {timeText(item.at)}
          </li>
        ))}
      </ul>
    </details>
  );
}
