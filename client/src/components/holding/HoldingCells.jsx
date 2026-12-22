// 持仓概览（组合与券商账户）共用的单元格：资产（标币种）、收益配色、带报价日期的现价。
import { colors } from '../../constants/design-tokens';
import { priceDateLabel } from '../../utils/holdingDisplay';

const TONE_COLOR = { up: colors.up, down: colors.down, neutral: colors.textMuted };

export function PnlText({ text, tone, bold = false }) {
  return <span style={{ color: TONE_COLOR[tone] ?? colors.textMuted, fontWeight: bold ? 600 : 400 }}>{text}</span>;
}

export function AssetCell({ position }) {
  return (
    <>
      <div style={{ fontWeight: 600, color: colors.textPrimary }}>{position.symbol}</div>
      <div style={{ fontSize: 11, color: colors.textMuted }}>
        {[position.market, position.currency, position.assetType].filter(Boolean).join(' · ')}
      </div>
    </>
  );
}

/** 现价：普通文本样式；实际报价日期紧随其后（价格回退到上一交易日或更早时，日期即回退依据）。 */
export function PriceWithDate({ position, text }) {
  const date = priceDateLabel(position);
  return (
    <>
      <span>{text}</span>
      {date && <div style={{ fontSize: 11, color: colors.textMuted }}>{date}</div>}
    </>
  );
}
