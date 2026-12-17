// 过期价格提示（#46）：这些标的仍按旧价计入市值与占比，这里逐项标明价格日期。
import { stalePriceText } from '../utils/priceFreshness';
import { Banner } from './ui';

export default function StalePriceBanner({ items = [], className }) {
  if (items.length === 0) return null;
  return (
    <Banner tone="warning" title="以下价格已过期或无法判断新旧，相关市值与占比可能不准" className={className}>
      <ul className="list-disc pl-5">
        {items.map(item => <li key={`${item.accountId ?? ''}-${item.symbol}`}>{stalePriceText(item)}</li>)}
      </ul>
    </Banner>
  );
}
