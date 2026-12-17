// 品牌横版标志（#153）。规范见 docs/prototypes/portomind-brand/：图标与字标间距为图标边长的 1/4，
// 字标 700 字重、单一深墨色。字标用页面文字渲染，不依赖 SVG 内的 <text> 与系统字体。
import markUrl from '../assets/portomind-mark.svg';
import { colors } from '../constants/design-tokens';

export function BrandLogo({ size = 32, children }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: size / 4 }}>
      <img src={markUrl} alt="" width={size} height={size} />
      <div>
        <div style={{ fontSize: size / 2, fontWeight: 700, letterSpacing: '-0.04em', color: colors.brandInk }}>
          PortoMind
        </div>
        {children}
      </div>
    </div>
  );
}
