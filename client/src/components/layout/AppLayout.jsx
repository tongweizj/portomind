// src/components/layout/AppLayout.jsx
// v1.3.0 外壳：218px 侧栏 + 60px 顶栏；顶栏左侧为当前页面标题，右侧保留全局搜索。
// 铃铛与账户菜单在侧栏底部用户区；内容区最大宽度 1280px 居中。
// 强制改密闸门（TASK-058 U2 / FS §4.2）：mustChangePassword=true 时，除 /account 外的页面
// 只渲染「需要修改密码后才能继续」屏——业务页不挂载，避免整页并行发请求全 403 的噪声。
import { useState } from 'react';
import { Outlet, useLocation } from 'react-router';
import { Search } from 'lucide-react';
import Sidebar from './Sidebar';
import { BreadcrumbContext } from './breadcrumbContext';
import { useAuth } from '../auth/authContext';
import ForcedChangeScreen from '../auth/ForcedChangeScreen';
import { resolveBreadcrumb } from '../../constants/breadcrumbs';
import { colors, fontStack, radii } from '../../constants/design-tokens';
import { ROUTES } from '../../constants/routes';

function Breadcrumb({ trail }) {
  if (!trail) return <div />;
  return (
    <h1
      aria-current="page"
      title={trail.title}
      style={{
        margin: 0,
        fontSize: 24,
        lineHeight: 1.2,
        fontWeight: 700,
        letterSpacing: '-0.025em',
        color: colors.textPrimary,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}
    >
      {trail.title}
    </h1>
  );
}

export default function AppLayout() {
  const { pathname } = useLocation();
  const { mustChangePassword } = useAuth();
  const [entityLabel, setEntityLabel] = useState(null);
  const forcedPasswordChange = mustChangePassword && pathname !== ROUTES.ACCOUNT;
  const trail = forcedPasswordChange
    ? { title: '需要修改密码', parents: [] }
    : resolveBreadcrumb(pathname, entityLabel);

  return (
    <BreadcrumbContext.Provider value={setEntityLabel}>
      <div
        className="pm-shell flex min-h-screen"
        style={{ backgroundColor: colors.bgPage, fontFamily: fontStack.sans, color: colors.textPrimary }}
      >
        <Sidebar />

        <div className="pm-workspace flex-1 flex flex-col">
          <header
            className="pm-topbar flex items-center"
            style={{
              gap: 16,
              backgroundColor: colors.bgPage,
              position: 'sticky',
              top: 0,
              zIndex: 20,
            }}
          >
            <Breadcrumb trail={trail} />
            <div style={{ flex: 1 }} />

            {/* 右侧搜索；铃铛与账户菜单在侧栏底部用户区 */}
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

            {/* 铃铛与账户设置已迁入侧栏底部用户区（#247） */}
          </header>

          <main className="flex-1" style={{ minWidth: 0 }}>
            <div className="pm-content">
              {forcedPasswordChange ? <ForcedChangeScreen /> : <Outlet />}
            </div>
          </main>
        </div>
      </div>
    </BreadcrumbContext.Provider>
  );
}
