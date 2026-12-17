// src/components/layout/AppLayout.jsx
// 3.0 原型（docs/prototypes/3.0/portomind-prototype.html）的外壳：
//   - 顶栏：高 66px、与页面同底色；左侧面包屑（resolveBreadcrumb 统一生成，页面内不再放大标题）
//   - 右侧：搜索框 + 铃铛（未读徽标，跳 /alerts/rules）+ 账户头像下拉（TASK-058 U2）
//   - 内容区最大宽度 1600px 居中
// 强制改密闸门（TASK-058 U2 / FS §4.2）：mustChangePassword=true 时，除 /account 外的页面
// 只渲染「需要修改密码后才能继续」屏——业务页不挂载，避免整页并行发请求全 403 的噪声。
import { useState } from 'react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router';
import { Bell, Search } from 'lucide-react';
import Sidebar from './Sidebar';
import UserMenu from './UserMenu';
import { BreadcrumbContext } from './breadcrumbContext';
import { useUnreadAlertCount } from '../../hooks/useAlerts';
import { useAuth } from '../auth/authContext';
import ForcedChangeScreen from '../auth/ForcedChangeScreen';
import { resolveBreadcrumb } from '../../constants/breadcrumbs';
import { colors, layout, fontStack, radii } from '../../constants/design-tokens';
import { ROUTES } from '../../constants/routes';

function Breadcrumb({ trail }) {
  if (!trail) return <div />;
  const { title, parents } = trail;
  const isRoot = parents.length === 0;
  return (
    <nav aria-label="页面位置" className="flex items-center" style={{ gap: 8, minWidth: 0, whiteSpace: 'nowrap' }}>
      {parents.map(([to, label]) => (
        <span key={to + label} className="flex items-center" style={{ gap: 8, minWidth: 0 }}>
          <Link to={to} title={label} style={{ color: colors.brand, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {label}
          </Link>
          <span aria-hidden="true" style={{ color: colors.textMuted }}>›</span>
        </span>
      ))}
      <h1
        aria-current="page"
        title={title}
        style={{
          margin: 0,
          fontSize: isRoot ? 23 : 17,
          fontWeight: 700,
          letterSpacing: isRoot ? '-0.025em' : 0,
          color: colors.textPrimary,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {title}
      </h1>
    </nav>
  );
}

export default function AppLayout() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { mustChangePassword } = useAuth();
  const [entityLabel, setEntityLabel] = useState(null);
  // 强制改密期间只放行改密码/登出/查会话，未读徽标轮询会被 403 → 直接停掉，避免噪声请求
  const { count } = useUnreadAlertCount({ enabled: !mustChangePassword });
  const forcedPasswordChange = mustChangePassword && pathname !== ROUTES.ACCOUNT;
  const trail = forcedPasswordChange
    ? { title: '需要修改密码', parents: [] }
    : resolveBreadcrumb(pathname, entityLabel);

  return (
    <BreadcrumbContext.Provider value={setEntityLabel}>
      <div
        className="flex min-h-screen"
        style={{ backgroundColor: colors.bgPage, fontFamily: fontStack.sans, color: colors.textPrimary }}
      >
        <Sidebar />

        <div className="flex-1 flex flex-col" style={{ marginLeft: layout.sidebarWidth, minWidth: 0 }}>
          <header
            className="flex items-center"
            style={{
              height: layout.topbarHeight,
              flex: `0 0 ${layout.topbarHeight}px`,
              gap: 16,
              padding: `0 ${layout.contentPaddingX}px`,
              backgroundColor: colors.bgPage,
              borderBottom: `1px solid ${colors.border}`,
              position: 'sticky',
              top: 0,
              zIndex: 20,
            }}
          >
            <Breadcrumb trail={trail} />
            <div style={{ flex: 1 }} />

            {/* 右侧：搜索 + 铃铛 + 账户下拉（唯一账户/登出入口） */}
            <div className="relative">
              <input
                type="text"
                placeholder="搜索资产、组合…"
                aria-label="搜索"
                className="text-sm focus:outline-none"
                style={{
                  padding: '8px 12px 8px 32px',
                  width: 240,
                  borderRadius: radii.md,
                  backgroundColor: colors.controlBg,
                  border: '1px solid transparent',
                  color: colors.textPrimary,
                }}
              />
              <Search className="absolute" style={{ left: 10, top: 10, color: colors.textMuted }} size={15} />
            </div>

            {/* 提醒中心入口：未读徽标（PRD AL-07 / FAM-03） */}
            <button
              type="button"
              onClick={() => navigate(ROUTES.ALERT_RULES)}
              title="提醒规则"
              aria-label={count > 0 ? `提醒规则，${count} 条未读` : '提醒规则'}
              className="relative flex items-center justify-center transition-colors"
              style={{
                width: 34,
                height: 34,
                borderRadius: radii.pill,
                border: 'none',
                backgroundColor: colors.controlBg,
                cursor: 'pointer',
              }}
            >
              <Bell size={17} color={colors.textSecondary} />
              {count > 0 && (
                <span
                  className="absolute flex items-center justify-center font-semibold"
                  style={{
                    top: -5,
                    right: -5,
                    minWidth: 18,
                    height: 18,
                    padding: '0 4px',
                    borderRadius: radii.pill,
                    backgroundColor: colors.danger,
                    color: colors.textInverse,
                    fontSize: 10,
                    lineHeight: 1,
                  }}
                >
                  {count > 99 ? '99+' : count}
                </span>
              )}
            </button>

            {/* TASK-058 U2：账户设置 / 系统设置（仅 admin）/ 提醒规则 / 退出登录 */}
            <UserMenu />
          </header>

          <main className="flex-1" style={{ minWidth: 0 }}>
            <div
              style={{
                width: '100%',
                maxWidth: layout.contentMaxWidth,
                margin: '0 auto',
                padding: `${layout.contentPaddingY}px ${layout.contentPaddingX}px 84px`,
              }}
            >
              {forcedPasswordChange ? <ForcedChangeScreen /> : <Outlet />}
            </div>
          </main>
        </div>
      </div>
    </BreadcrumbContext.Provider>
  );
}
