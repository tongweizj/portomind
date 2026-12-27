// src/pages/Portfolio/Detail.jsx
// v1.3.0 组合详情：
//   - 顶部人民币摘要（KpiCards），下面是 5 个主 Tab：持仓概览 / 持仓历史 / 再平衡 / 交易记录 / 券商账户
//   - 成员账户加入、转入、移出保留在「券商账户」Tab（TASK-120）
import { Navigate, useParams } from 'react-router';
import { PORTFOLIO_DEFAULT_TAB, ROUTES } from '../../constants/routes';
import { colors, fontStack } from '../../constants/design-tokens';
import { usePortfolio } from '../../hooks/usePortfolio';
import { usePortfolioMembers } from '../../hooks/usePortfolioMembers';
import { Tabs } from '../../components/ui';
import KpiCards from '../../components/portfolio/KpiCards';
import PortfolioAccounts from '../../components/portfolio/PortfolioAccounts';
import PortfolioHeader from '../../components/portfolio/PortfolioHeader';
import StrategySettings from './StrategySettings';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import PositionOverview from '../../components/portfolio/PositionOverview';
import PositionHistory from '../../components/portfolio/PositionHistory';
import OperationAdvice from '../../components/portfolio/OperationAdvice';
import Transactions from '../../components/portfolio/Transactions';

const TABS = [
  { key: 'positions', label: '持仓概览', component: PositionOverview, needsMembers: true },
  { key: 'position-history', label: '持仓历史', component: PositionHistory, needsMembers: true },
  { key: 'rebalance', label: '操作建议', component: OperationAdvice },
  { key: 'transactions', label: '交易记录', component: Transactions },
  { key: 'members', label: '券商账户', component: null },
];

// 策略设置是独立页面：隐藏摘要、Tab 与编辑入口，保留面包屑中的组合名
function StrategyPage({ portfolio }) {
  useBreadcrumbLabel(portfolio?.name);
  return <StrategySettings />;
}

export default function Detail() {
  const { id, tab, recordId } = useParams();
  const { data: portfolio } = usePortfolio(id);
  const { members, isSuccess } = usePortfolioMembers(id);

  if (tab === 'rebalance-settings') {
    return (
      <div style={{ fontFamily: fontStack.sans, color: colors.textPrimary }}>
        <StrategyPage portfolio={portfolio} />
      </div>
    );
  }

  // 省略 Tab 或 Tab 名无法识别（含旧书签的 /basic、/overview）时，改写到默认 Tab；
  // 检查记录详情路由（/rebalance/records/:recordId）归入操作建议 Tab。
  const effectiveTab = recordId ? 'rebalance' : tab;
  const active = TABS.find(item => item.key === effectiveTab);
  if (!active) return <Navigate to={ROUTES.PORTFOLIO_TAB(id, PORTFOLIO_DEFAULT_TAB)} replace />;
  const ActiveTab = active.component;

  return (
    <div style={{ fontFamily: fontStack.sans, color: colors.textPrimary }}>
      {/* Header 信息与操作（标题由顶栏承担） */}
      <PortfolioHeader id={id} />
      <KpiCards />

      {/* Tab 导航 */}
      <Tabs
        label="组合详情导航"
        items={TABS.map(item => ({ key: item.key, label: item.label, to: ROUTES.PORTFOLIO_TAB(id, item.key) }))}
      />

      {/* Tab 内容 */}
      <div style={{ paddingTop: 24 }}>
        {active.key === 'members' ? (
          portfolio && <PortfolioAccounts key={id} portfolio={portfolio} />
        ) : active.needsMembers && isSuccess && members.length === 0 ? (
          <p className="text-center text-sm" style={{ color: colors.textMuted }}>暂无成员账户，暂无持仓与表现数据。</p>
        ) : (
          // 成员变化后整个 Tab 重新挂载，各子页按当前成员重新取数
          <ActiveTab key={members.map(account => account.id).join()} />
        )}
      </div>
    </div>
  );
}
