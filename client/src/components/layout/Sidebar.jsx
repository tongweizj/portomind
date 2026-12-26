// v1.3.0 侧栏：固定 218px 浅灰底、分组常显、激活项蓝字浅蓝底；底部为账户菜单、通知铃铛与版本号。
import { Link, useLocation } from 'react-router';
import { ROUTE_PATTERNS, ROUTES } from '../../constants/routes';
import { LOG_TAB_ALERTS, LOG_TAB_PARAM } from '../../constants/logTabs';
import NotificationBell from './NotificationBell';
import UserMenu from './UserMenu';

const logsUrl = tab => (tab === 'board' ? ROUTES.LOGS : `${ROUTES.LOGS}?${LOG_TAB_PARAM}=${tab}`);

const isPortfolioListPath = pathname =>
  pathname === ROUTES.PORTFOLIO_LIST
  || pathname.startsWith(ROUTES.PORTFOLIO_NEW)
  || pathname.startsWith(ROUTES.PORTFOLIO_EDIT(''))
  || pathname.startsWith(`${ROUTE_PATTERNS.PORTFOLIO_TAB.split('/:')[0]}/`)
  || /^\/portfolios\/[^/]+\/transactions/.test(pathname);

export default function Sidebar() {
  const { pathname, search } = useLocation();
  const logTab = new URLSearchParams(search).get(LOG_TAB_PARAM);
  const activeTab = logTab || 'board';

  const familyChildren = [
    { to: ROUTES.FAMILY_OVERVIEW, label: '家庭总览', active: p => p === ROUTES.FAMILY_OVERVIEW },
    { to: ROUTES.FAMILY_CALENDAR(), label: '资产日历', active: p => p === ROUTES.FAMILY_CALENDAR() },
    { to: ROUTES.PORTFOLIO_LIST, label: '组合列表', active: isPortfolioListPath },
    { to: ROUTES.BROKERAGE_ACCOUNT_LIST, label: '券商账户', active: p => p.startsWith(ROUTES.BROKERAGE_ACCOUNT_LIST) },
    { to: ROUTES.PORTFOLIO_TX_ALL, label: '全部交易', active: p => p === ROUTES.PORTFOLIO_TX_ALL },
  ];
  const priceChildren = [
    { to: ROUTES.PRICES, label: '今日行情', active: p => (p.startsWith(ROUTES.PRICES) && p !== ROUTES.TRADING_CALENDAR) || p.startsWith(ROUTES.ASSET_LIST) },
    { to: ROUTES.TRADING_CALENDAR, label: '交易日历', active: p => p === ROUTES.TRADING_CALENDAR },
  ];
  const opsChildren = [
    { to: logsUrl('board'), label: '任务看板', active: p => p === ROUTES.LOGS && activeTab === 'board' },
    { to: logsUrl('assets'), label: '资产数据', active: p => p === ROUTES.LOGS && activeTab === 'assets' },
    { to: logsUrl('server'), label: '服务器日志', active: p => p === ROUTES.LOGS && activeTab === 'server' },
    { to: logsUrl('task'), label: '任务日志', active: p => p === ROUTES.LOGS && activeTab === 'task' },
    { to: logsUrl(LOG_TAB_ALERTS), label: '提醒', active: p => p === ROUTES.LOGS && activeTab === LOG_TAB_ALERTS },
  ];

  const group = (label, children) => {
    const active = children.some(child => child.active(pathname));
    return (
      <div key={label}>
        <div className={`pm-channel${active ? ' is-active' : ''}`}>
          {label}
          <span aria-hidden="true">⌄</span>
        </div>
        <div className="pm-subnav">
          {children.map(child => {
            const selected = child.active(pathname);
            return (
              <Link key={child.label} to={child.to} aria-current={selected ? 'page' : undefined} className={selected ? 'is-active' : undefined}>
                {child.label}
              </Link>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <aside className="pm-sidebar">
      <div className="pm-brand">
        <span className="pm-brand-mark" aria-hidden="true"><i /><i /><i /></span>
        PortoMind
      </div>
      <nav aria-label="主导航" className="pm-nav">
        <Link to={ROUTES.DASHBOARD} className={`pm-channel${pathname === ROUTES.DASHBOARD ? ' is-active' : ''}`}>Dashboard</Link>
        {group('家庭投资', familyChildren)}
        {group('行情数据', priceChildren)}
        {group('运维中心', opsChildren)}
      </nav>
      <div className="pm-userfoot">
        <div className="flex items-center" style={{ gap: 6 }}>
          <div style={{ flex: 1, minWidth: 0 }}><UserMenu /></div>
          <NotificationBell />
        </div>
        <div className="pm-version">{__APP_VERSION__}</div>
      </div>
    </aside>
  );
}
