// 持仓表里的现价：价格过期或无法判断时，在下方标出价格日期。
import { colors } from '../constants/design-tokens';
import { needsPriceWarning } from '../utils/priceFreshness';

export default function PriceCell({ position, text }) {
  if (!needsPriceWarning(position)) return text;
  return (
    <>
      {text}
      <div style={{ fontSize: 11, color: colors.statusWarn }}>
        {position.priceStale ? '过期' : '新旧未知'}{position.priceDate ? ` · ${position.priceDate}` : ''}
      </div>
    </>
  );
}
