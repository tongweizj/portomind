// 持仓表里的现价：价格过期或无法判断时，在下方标出价格日期。
import { colors } from '../constants/design-tokens';
import { describeFreshness, needsPriceWarning } from '../utils/priceFreshness';

export default function PriceCell({ position, text }) {
  if (!needsPriceWarning(position)) return text;
  return (
    <>
      {text}
      <div style={{ fontSize: 11, color: colors.statusWarn }}>
        {describeFreshness({ hasPrice: true, stale: position.priceStale }).text}{position.priceDate ? ` · ${position.priceDate}` : ''}
      </div>
    </>
  );
}
