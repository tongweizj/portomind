// src/pages/Portfolio/Detail.jsx
// 与 Ardot 设计稿 Screen/PortfolioDetail 对齐：
//   - Header：返回链接 + 组合标题 + Chip 行（类型/币种/最近再平衡）
//   - 4 个主 Tab：持仓概览 / 持仓历史 / 再平衡 / 交易记录
//   - 主 Tab 用 ui/Tabs（3.0 原型 .tabs：激活态品牌蓝 + 浅蓝底 + 下划线）
import { Navigate, useParams } from 'react-router';
import { ROUTES } from '../../constants/routes';
import { colors, fontStack } from '../../constants/design-tokens';
import { Tabs } from '../../components/ui';
import PortfolioHeader from '../../components/portfolio/PortfolioHeader';
import PositionOverview from '../../components/portfolio/PositionOverview';
import PositionHistory from '../../components/portfolio/PositionHistory';
import Rebalance from '../../components/portfolio/Rebalance';
import Transactions from '../../components/portfolio/Transactions';

const TABS = [
  { key: 'positions', label: '持仓概览', component: PositionOverview },
  { key: 'position-history', label: '持仓历史', component: PositionHistory },
  { key: 'rebalance', label: '再平衡', component: Rebalance },
  { key: 'transactions', label: '交易记录', component: Transactions },
];

const DEFAULT_TAB = 'positions';

export default function Detail() {
  const { id, tab } = useParams();
  if (!tab) return <Navigate to={ROUTES.PORTFOLIO_TAB(id, DEFAULT_TAB)} replace />;

  const active = TABS.find(item => item.key === tab);
  if (!active) return <Navigate to={ROUTES.PORTFOLIO_TAB(id, DEFAULT_TAB)} replace />;
  const ActiveTab = active.component;

  return (
    <div style={{ fontFamily: fontStack.sans, color: colors.textPrimary }}>
      {/* 头部：返回链接 + 标题 + Chip 行 */}
      <PortfolioHeader id={id} />

      {/* Tab 导航 */}
      <Tabs
        label="组合详情导航"
        items={TABS.map(item => ({ key: item.key, label: item.label, to: ROUTES.PORTFOLIO_TAB(id, item.key) }))}
      />

      {/* Tab 内容 */}
      <div style={{ paddingTop: 24 }}>
        <ActiveTab />
      </div>
    </div>
  );
}
