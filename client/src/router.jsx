import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useParams,
} from 'react-router';

import AppLayout from './components/layout/AppLayout';
import { AuthProvider } from './components/auth/AuthProvider';
import RequireAuth from './components/auth/RequireAuth';
import { ROUTE_PATTERNS, ROUTES } from './constants/routes';
import { LOG_TAB_ASSETS, LOG_TAB_PARAM, REMINDER_VIEW_RULES } from './constants/logTabs';
import Account from './pages/Account';
import AccountUsers from './pages/AccountUsers';
import AssetDetail from './pages/Asset/AssetDetail';
import AssetForm from './pages/Asset/AssetForm';
import AssetList from './pages/Asset/AssetList';
import AccountTransactionForm from './pages/BrokerageAccount/AccountTransactionForm';
import AccountTransferForm from './pages/BrokerageAccount/AccountTransferForm';
import BrokerageAccountDetail from './pages/BrokerageAccount/BrokerageAccountDetail';
import BrokerageAccountForm from './pages/BrokerageAccount/BrokerageAccountForm';
import BrokerageAccountList from './pages/BrokerageAccount/BrokerageAccountList';
import Dashboard from './pages/Dashboard';
import FamilyCalendar from './pages/FamilyCalendar';
import FamilyOverview from './pages/FamilyOverview';
import Login from './pages/Login';
import LogViewer from './pages/LogViewer';
import Detail from './pages/Portfolio/Detail';
import List from './pages/Portfolio/List';
import PortfolioForm from './pages/Portfolio/PortfolioForm';
import History from './pages/Prices/History';
import Today from './pages/Prices/Today';
import TradingCalendar from './pages/Prices/TradingCalendar';
import ImportTransactions from './pages/Transaction/ImportTransactions';
import RetiredPortfolioTransaction from './pages/Transaction/RetiredPortfolioTransaction';
import TransactionList from './pages/Transaction/TransactionList';

// 旧路由兼容（OQ5）：/assets/edit/:id → /instruments/edit/:id，保留 id
function LegacyAssetEditRedirect() {
  const { id } = useParams();
  return <Navigate to={ROUTES.ASSET_EDIT(id)} replace />;
}

// TASK-058 U2：认证 Provider 必须在 Router 内（需要 useNavigate），QueryClient 在更外层。
// /login 是唯一公开页面（不套 AppLayout）；其余路由全部经 RequireAuth 守卫。
export default function AppRouter() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path={ROUTE_PATTERNS.LOGIN} element={<Login />} />

          <Route element={<RequireAuth />}>
            <Route element={<AppLayout />}>
              {/* ── 首页与家庭总览 ── */}
              <Route path={ROUTE_PATTERNS.DASHBOARD} element={<Dashboard />} />
              <Route path={ROUTE_PATTERNS.FAMILY_OVERVIEW} element={<FamilyOverview />} />
              <Route path={ROUTE_PATTERNS.FAMILY_CALENDAR} element={<FamilyCalendar />} />

              {/* ── 顶栏入口（铃铛与头像下拉），不占侧栏导航位 ── */}
              <Route path={ROUTE_PATTERNS.ALERT_RULES} element={<Navigate to={ROUTES.REMINDERS(REMINDER_VIEW_RULES)} replace />} />
              <Route path={ROUTE_PATTERNS.ACCOUNT} element={<Account />} />
              <Route path={ROUTE_PATTERNS.ACCOUNT_USERS} element={<AccountUsers />} />

              {/* ── 组合：列表、新建/编辑（同一表单）、详情（Tab 由 :tab 区分） ── */}
              <Route path={ROUTE_PATTERNS.PORTFOLIO_LIST} element={<List />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_NEW} element={<PortfolioForm />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_EDIT} element={<PortfolioForm />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TAB} element={<Detail />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_CHECK_RECORD} element={<Detail />} />

              {/*
                ── 交易 ──
                「全部交易」是全部券商账户流水的只读聚合页；手工写入与导入只在券商账户内进行
                （TASK-118）。组合下的 new / edit / import 只为旧书签保留，页面给出引导。
              */}
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TX_ALL} element={<TransactionList />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TX_NEW} element={<RetiredPortfolioTransaction />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TX_EDIT} element={<RetiredPortfolioTransaction />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TX_IMPORT} element={<RetiredPortfolioTransaction />} />

              {/* ── 券商账户：账户本身，以及账户内的流水与划转 ── */}
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_LIST} element={<BrokerageAccountList />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_NEW} element={<BrokerageAccountForm />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_DETAIL} element={<BrokerageAccountDetail />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_EDIT} element={<BrokerageAccountForm />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_TX_NEW} element={<AccountTransactionForm />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_TX_EDIT} element={<AccountTransactionForm />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_TX_IMPORT} element={<ImportTransactions />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_TRANSFER_NEW} element={<AccountTransferForm />} />

              {/* ── 行情与标的：标的列表从「今日行情」屏底进入，不占顶层导航 ── */}
              <Route path={ROUTE_PATTERNS.PRICES} element={<Today />} />
              <Route path={ROUTE_PATTERNS.TRADING_CALENDAR} element={<TradingCalendar />} />
              <Route path={ROUTE_PATTERNS.PRICE_HISTORY} element={<History />} />
              <Route path={ROUTE_PATTERNS.ASSET_LIST} element={<AssetList />} />
              <Route path={ROUTE_PATTERNS.ASSET_NEW} element={<AssetForm />} />
              <Route path={ROUTE_PATTERNS.ASSET_EDIT} element={<AssetForm />} />
              <Route path={ROUTE_PATTERNS.ASSET_DETAIL} element={<AssetDetail />} />

              {/* ── 运维中心 ── */}
              <Route path={ROUTE_PATTERNS.LOGS} element={<LogViewer />} />

              {/*
                ═══════════════ 兼容层：只兜底旧链接，不承载页面 ═══════════════
                匹配按路径的具体程度决定，与这里的声明顺序无关。
                D-2：`/assets*` 三条重定向保留一个版本周期，避免旧书签 404。
                TASK-073：资产信息完整度页退休，重定向到运维中心的资产数据 Tab。
                TASK-044：旧 `/transactions` 路由族不单独重定向，由 `*` 落到组合列表。
              */}
              <Route
                path={ROUTE_PATTERNS.ASSET_INTEGRITY}
                element={<Navigate to={`${ROUTES.LOGS}?${LOG_TAB_PARAM}=${LOG_TAB_ASSETS}`} replace />}
              />
              <Route path="/assets" element={<Navigate to={ROUTES.ASSET_LIST} replace />} />
              <Route path="/assets/new" element={<Navigate to={ROUTES.ASSET_NEW()} replace />} />
              <Route path="/assets/edit/:id" element={<LegacyAssetEditRedirect />} />
              <Route path="*" element={<Navigate to={ROUTES.PORTFOLIO_LIST} replace />} />
            </Route>
          </Route>
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}
