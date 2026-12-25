// src/components/layout/Sidebar.jsx
// 3.0 原型（docs/prototypes/3.0/portomind-prototype.html）侧栏：
//   - 宽 216px、灰底 #E4E4E4；Logo 为品牌横版标志（BrandLogo，#153）
//   - 顶层 4 项：Dashboard / 家庭投资（可展开子项：家庭总览、组合列表、券商账户、全部交易）/ 行情数据 / 运维中心
//   - 图标统一品牌蓝；激活项用中灰底 + 主文字色
//   - 底部用户区：账户菜单（向上展开）与通知铃铛，版本号在其下（#247）
// 信息架构沿革：TASK-044 交易收拢为组合子资源；TASK-050 移除「家庭视图」；
//   TASK-058 U2「提醒规则」移入顶栏头像下拉；TASK-067 `/logs` 改名「运维中心」；
//   TASK-122 首页改名 Dashboard，「组合管理」改为「家庭投资」并默认打开家庭总览。
import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import {
  LayoutGrid, Layers, LineChart, FileText, ChevronRight
} from 'lucide-react';
import { ROUTE_PATTERNS, ROUTES } from '../../constants/routes';
import { LOG_TAB_ALERTS, LOG_TAB_PARAM } from '../../constants/logTabs';
import { colors, layout, fontStack, radii } from '../../constants/design-tokens';
import { BrandLogo } from '../BrandLogo';
import NotificationBell from './NotificationBell';
import UserMenu from './UserMenu';
import { parentClick } from '../../utils/sidebarNav';

// 「组合列表」族：组合增删改查与详情 Tab 都算它的落点。
// `/portfolios/transactions`（「全部交易」）第二段是字面量 `transactions`，
// 下面的正则要求第二段是 id 且后接 `/transactions`，因此天然不被命中。
// TASK-047 M-1：交易写路由族 `/portfolios/:id/transactions/{new,edit/:txId,import}` 也归组合列表。
const isPortfolioListPath = (pathname) =>
  pathname === ROUTES.PORTFOLIO_LIST
  || pathname.startsWith(ROUTES.PORTFOLIO_NEW)
  || pathname.startsWith(ROUTES.PORTFOLIO_EDIT(''))
  || pathname.startsWith(`${ROUTE_PATTERNS.PORTFOLIO_TAB.split('/:')[0]}/`)
  || /^\/portfolios\/[^/]+\/transactions/.test(pathname);

// `active` 为显式判定函数，不用 NavLink 的前缀匹配 ——
// 否则「组合列表」`/portfolios` 会在「全部交易」等子路径上同时高亮。
const navItems = [
  { to: ROUTES.DASHBOARD, icon: LayoutGrid, label: 'Dashboard', active: (p) => p === ROUTES.DASHBOARD },
  {
    to: ROUTES.FAMILY_OVERVIEW,
    icon: Layers,
    label: '家庭投资',
    // #179：点击父项 = 展开并进入家庭总览；再次点击只收起、保留当前页面
    toggleOnClick: true,
    children: [
      { to: ROUTES.FAMILY_OVERVIEW, label: '家庭总览', active: (p) => p === ROUTES.FAMILY_OVERVIEW },
      { to: ROUTES.FAMILY_CALENDAR(), label: '资产日历', active: (p) => p === ROUTES.FAMILY_CALENDAR() },
      { to: ROUTES.PORTFOLIO_LIST, label: '组合列表', active: isPortfolioListPath },
      { to: ROUTES.BROKERAGE_ACCOUNT_LIST, label: '券商账户', active: (p) => p.startsWith(ROUTES.BROKERAGE_ACCOUNT_LIST) },
      { to: ROUTES.PORTFOLIO_TX_ALL, label: '全部交易', active: (p) => p === ROUTES.PORTFOLIO_TX_ALL },
    ],
  },
  // 行情数据频道：今日行情 + 标的列表 / 标的详情
  {
    to: ROUTES.PRICES,
    icon: LineChart,
    label: '行情数据',
    children: [
      { to: ROUTES.PRICES, label: '今日行情', active: (p) => (p.startsWith(ROUTES.PRICES) && p !== ROUTES.TRADING_CALENDAR) || p.startsWith(ROUTES.ASSET_LIST) },
      { to: ROUTES.TRADING_CALENDAR, label: '交易日历', active: (p) => p === ROUTES.TRADING_CALENDAR },
    ],
  },
  {
    to: ROUTES.LOGS,
    icon: FileText,
    label: '运维中心',
    active: (p) => p.startsWith(ROUTES.LOGS),
    children: [
      {
        to: ROUTES.REMINDERS(),
        label: '提醒',
        active: (p, search) => p === ROUTES.LOGS && new URLSearchParams(search).get(LOG_TAB_PARAM) === LOG_TAB_ALERTS,
      },
    ],
  },
];

const itemStyle = (isActive) => ({
  display: 'flex',
  alignItems: 'center',
  gap: 12,
  minHeight: 39,
  padding: '8px 12px',
  borderRadius: radii.md,
  fontSize: 14,
  fontWeight: isActive ? 600 : 500,
  color: isActive ? colors.textPrimary : colors.textSecondary,
  backgroundColor: isActive ? colors.navActive : 'transparent',
  textDecoration: 'none',
  transition: 'background-color .15s, color .15s',
});

export default function Sidebar() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  // OQ4 / AC11：子项默认收起，由 chevron 切换；展开态按父项（label）各自记录，互不影响，
  // **不持久化**（仅组件内 useState，不写 localStorage/sessionStorage），刷新即回到收起态。
  // 注：3.0 原型在组合频道内自动展开子项，与 AC11 冲突，此处保留 AC11。
  const [expandedItems, setExpandedItems] = useState({});
  const toggleItem = (key) => setExpandedItems(prev => ({ ...prev, [key]: !prev[key] }));

  return (
    <aside
      style={{
        width: layout.sidebarWidth,
        backgroundColor: colors.sidebarBg,
        borderRight: `1px solid ${colors.border}`,
        fontFamily: fontStack.sans,
        color: colors.textPrimary,
      }}
      className="h-screen fixed top-0 left-0 z-30 flex flex-col"
    >
      {/* Logo 块 */}
      <div className="flex items-center" style={{ padding: '29px 22px 26px' }}>
        <BrandLogo />
      </div>

      <nav aria-label="主导航" className="flex-1 flex flex-col" style={{ padding: '0 13px', gap: 5 }}>
        {navItems.map(({ to, icon: Icon, label, active, children, toggleOnClick }) => {
          const childActive = Boolean(children?.some(child => child.active(pathname, search)));
          const isActive = childActive || Boolean(active?.(pathname));
          const icon = <Icon size={18} color={colors.brand} strokeWidth={isActive ? 2.2 : 1.8} style={{ flex: '0 0 18px' }} />;

          if (!children) {
            return (
              <Link key={to} to={to} aria-current={isActive ? 'page' : undefined} style={itemStyle(isActive)}>
                {icon}
                <span>{label}</span>
              </Link>
            );
          }

          // 含二级子项的父项：文本区跳落点，右侧 chevron 单独切换展开
          const expanded = Boolean(expandedItems[label]);
          return (
            <div key={label} className="flex flex-col" style={{ gap: 4 }}>
              <div className="flex items-center" style={{ ...itemStyle(isActive), padding: 0 }}>
                {toggleOnClick ? (
                  <button
                    type="button"
                    onClick={() => {
                      const action = parentClick(expanded);
                      setExpandedItems(prev => ({ ...prev, [label]: action.expanded }));
                      if (action.navigate) navigate(to);
                    }}
                    aria-expanded={expanded}
                    style={{ ...itemStyle(isActive), backgroundColor: 'transparent', flex: 1, minWidth: 0, border: 'none', cursor: 'pointer', textAlign: 'left' }}
                  >
                    {icon}
                    <span>{label}</span>
                  </button>
                ) : (
                  <Link
                    to={to}
                    style={{ ...itemStyle(isActive), backgroundColor: 'transparent', flex: 1, minWidth: 0 }}
                  >
                    {icon}
                    <span>{label}</span>
                  </Link>
                )}
                <button
                  type="button"
                  onClick={() => toggleItem(label)}
                  aria-expanded={expanded}
                  aria-label={expanded ? `收起${label}` : `展开${label}`}
                  style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: '8px 10px 8px 2px',
                    display: 'flex',
                    alignItems: 'center',
                  }}
                >
                  <ChevronRight
                    size={16}
                    color={colors.textMuted}
                    strokeWidth={2}
                    style={{ transform: expanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s ease' }}
                  />
                </button>
              </div>

              {expanded && children.map(child => {
                const on = child.active(pathname, search);
                return (
                  <Link
                    key={child.to + child.label}
                    to={child.to}
                    aria-current={on ? 'page' : undefined}
                    style={{ ...itemStyle(on), fontSize: 13, paddingLeft: 44 }}
                  >
                    {child.label}
                  </Link>
                );
              })}
            </div>
          );
        })}
      </nav>

      {/* 底部用户区：账户菜单向上展开，右侧铃铛默认进入待处理提醒 */}
      <div style={{ padding: '0 14px 18px' }}>
        <div style={{ height: 1, backgroundColor: colors.borderStrong, margin: '0 4px 10px' }} />
        <div className="flex items-center" style={{ gap: 6 }}>
          <div style={{ flex: 1, minWidth: 0 }}><UserMenu /></div>
          <NotificationBell />
        </div>
        <div className="flex items-center" style={{ gap: 8, color: colors.textMuted, fontSize: 12, padding: '8px 4px 0' }}>
          <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', backgroundColor: colors.brand }} />
          v{__APP_VERSION__} · 自托管
        </div>
      </div>
    </aside>
  );
}
