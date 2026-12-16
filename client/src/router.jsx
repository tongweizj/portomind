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
import { LOG_TAB_ASSETS, LOG_TAB_PARAM } from './constants/logTabs';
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
import FamilyOverview from './pages/FamilyOverview';
import Login from './pages/Login';
import LogViewer from './pages/LogViewer';
import AlertRules from './pages/Alerts/AlertRules';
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
              <Route path="/" element={<Dashboard />} />

              <Route path={ROUTE_PATTERNS.FAMILY_OVERVIEW} element={<FamilyOverview />} />

              <Route path="/alerts/rules" element={<AlertRules />} />

              {/* TASK-058 U2/U3：账户页与系统设置页（入口在顶栏头像下拉，不占侧栏导航位） */}
              <Route path={ROUTE_PATTERNS.ACCOUNT} element={<Account />} />
              <Route path={ROUTE_PATTERNS.ACCOUNT_USERS} element={<AccountUsers />} />

              {/*
                交易已收拢为组合子资源（TASK-044）：
                - `/portfolios/transactions` = 「全部交易」：全部券商账户的流水（只读，2 段字面量）
                - 手工写入在 `/brokerage-accounts/:id/transactions/*`（TASK-118）；组合下的 new / edit / import 只给引导
                - 旧 `/transactions` 路由族已删除，不做重定向（OQ3：命中 `*` 通配落 /portfolios）
                ⚠️ 字面量路由需先于动态路由声明：将来若新增 2 段 `/portfolios/:id`，聚合页会被吞掉。
              */}
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TX_ALL} element={<TransactionList />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TX_NEW} element={<RetiredPortfolioTransaction />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TX_EDIT} element={<RetiredPortfolioTransaction />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TX_IMPORT} element={<RetiredPortfolioTransaction />} />

              {/* 标的：列表从「今日行情」屏底进入，不占顶层导航 */}
              <Route path={ROUTE_PATTERNS.ASSET_LIST} element={<AssetList />} />
              <Route path={ROUTE_PATTERNS.ASSET_NEW} element={<AssetForm />} />
              {/* TASK-073：旧资产信息完整度页退休，保留路径重定向到新资产数据 tab。 */}
              <Route path={ROUTE_PATTERNS.ASSET_INTEGRITY} element={<Navigate to={`/logs?${LOG_TAB_PARAM}=${LOG_TAB_ASSETS}`} replace />} />
              <Route path={ROUTE_PATTERNS.ASSET_EDIT} element={<AssetForm />} />
              <Route path={ROUTE_PATTERNS.ASSET_DETAIL} element={<AssetDetail />} />

              <Route path="/prices" element={<Today />} />
              <Route path={ROUTE_PATTERNS.TRADING_CALENDAR} element={<TradingCalendar />} />
              <Route path="/prices/:symbol/history" element={<History />} />

              <Route path={ROUTE_PATTERNS.PORTFOLIO_LIST} element={<List />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_NEW} element={<PortfolioForm />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_EDIT} element={<PortfolioForm />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_VIEW} element={<Detail />} />
              <Route path={ROUTE_PATTERNS.PORTFOLIO_TAB} element={<Detail />} />

              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_LIST} element={<BrokerageAccountList />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_NEW} element={<BrokerageAccountForm />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_DETAIL} element={<BrokerageAccountDetail />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_EDIT} element={<BrokerageAccountForm />} />

              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_TX_NEW} element={<AccountTransactionForm />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_TX_EDIT} element={<AccountTransactionForm />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_TX_IMPORT} element={<ImportTransactions />} />
              <Route path={ROUTE_PATTERNS.BROKERAGE_ACCOUNT_TRANSFER_NEW} element={<AccountTransferForm />} />

              <Route path="/logs" element={<LogViewer />} />

              {/*
                ═══════════════ 兼容层（仅旧链接兜底，必须置于实际路由之后）═══════════════

                D-2：`/assets*` 三条重定向**保留一个版本周期**，避免旧书签/历史链接 404。
                它们指向的是现行 `/instruments*` 路由，本身不承载页面。

                TASK-044：旧 `/transactions` 路由族已删除，由下方 `*` 通配承接落到组合列表页。
              */}
              <Route path="/assets" element={<Navigate to={ROUTES.ASSET_LIST} replace />} />
              <Route path="/assets/new" element={<Navigate to={ROUTES.ASSET_NEW()} replace />} />
              <Route path="/assets/edit/:id" element={<LegacyAssetEditRedirect />} />

              <Route
                path="*"
                element={<Navigate to={ROUTE_PATTERNS.PORTFOLIO_LIST} replace />}
              />
              {/* ═══════════════════════ 兼容层结束 ═══════════════════════ */}
            </Route>
          </Route>
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}
