// src/pages/Portfolio/Detail.jsx
// 与 Ardot 设计稿 Screen/PortfolioDetail 对齐：
//   - Header：返回链接 + 组合标题 + Chip 行（类型/币种/最近再平衡）
//   - 成员账户：加入 / 转入 / 移出（TASK-120），组合读数全部由成员汇总
//   - 4 个主 Tab：持仓概览 / 持仓历史 / 再平衡 / 交易记录
//   - 主 Tab 用 ui/Tabs（3.0 原型 .tabs：激活态品牌蓝 + 浅蓝底 + 下划线）
import { Navigate, useParams } from 'react-router';
import { ROUTES } from '../../constants/routes';
import { colors, fontStack } from '../../constants/design-tokens';
import { usePortfolio } from '../../hooks/usePortfolio';
import { usePortfolioMembers } from '../../hooks/usePortfolioMembers';
import { Tabs } from '../../components/ui';
import PortfolioAccounts from '../../components/portfolio/PortfolioAccounts';
import PortfolioHeader from '../../components/portfolio/PortfolioHeader';
import PositionOverview from '../../components/portfolio/PositionOverview';
import PositionHistory from '../../components/portfolio/PositionHistory';
import Rebalance from '../../components/portfolio/Rebalance';
import Transactions from '../../components/portfolio/Transactions';

const TABS = [
  { key: 'positions', label: '持仓概览', component: PositionOverview, needsMembers: true },
  { key: 'position-history', label: '持仓历史', component: PositionHistory, needsMembers: true },
  { key: 'rebalance', label: '再平衡', component: Rebalance },
  { key: 'transactions', label: '交易记录', component: Transactions },
];

const DEFAULT_TAB = 'positions';

export default function Detail() {
  const { id, tab } = useParams();
  const { data: portfolio } = usePortfolio(id);
  const { members, isSuccess } = usePortfolioMembers(id);
  if (!tab) return <Navigate to={ROUTES.PORTFOLIO_TAB(id, DEFAULT_TAB)} replace />;

  const active = TABS.find(item => item.key === tab);
  if (!active) return <Navigate to={ROUTES.PORTFOLIO_TAB(id, DEFAULT_TAB)} replace />;
  const ActiveTab = active.component;

  return (
    <div style={{ fontFamily: fontStack.sans, color: colors.textPrimary }}>
      {/* 头部：返回链接 + 标题 + Chip 行 */}
      <PortfolioHeader id={id} />
      {portfolio && <PortfolioAccounts key={id} portfolio={portfolio} />}

      {/* Tab 导航 */}
      <Tabs
        label="组合详情导航"
        items={TABS.map(item => ({ key: item.key, label: item.label, to: ROUTES.PORTFOLIO_TAB(id, item.key) }))}
      />

      {/* Tab 内容 */}
      <div style={{ paddingTop: 24 }}>
        {active.needsMembers && isSuccess && members.length === 0 ? (
          <p className="text-center text-sm" style={{ color: colors.textMuted }}>暂无成员账户，暂无持仓与表现数据。</p>
        ) : (
          // 成员变化后整个 Tab 重新挂载，各子页按当前成员重新取数
          <ActiveTab key={members.map(account => account.id).join()} />
        )}
      </div>
    </div>
  );
}
