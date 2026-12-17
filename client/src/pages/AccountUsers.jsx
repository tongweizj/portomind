// src/pages/AccountUsers.jsx
// TASK-058 U3：系统设置页（管理员用户管理，路由 /account/users；FS §4.4 / §6.3 / §13.2，D13 独立页面）。
// 规则要点：
// - 非 admin 直访 → ForbiddenUsersScreen（U3-R5，不静默、不空白）；
// - 用户只可停用/启用，不可删除（NG8）；新建账号由管理员设定初始密码 → 对方首登强制改密；
// - 自己那一行不提供「重置密码」（会清掉自己全部会话，D9），改为「改密码」跳 /account；
// - 唯一启用 admin 的「停用」「降级」按钮禁用 + title 说明原因（D-9），后端 409 仍兜底展示 message；
// - 行内操作成功 → 失效 ['users'] 缓存；改自己的角色 → 同步会话快照（顶栏入口据此立即隐藏）。
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useAuth } from '../components/auth/authContext';
import ForbiddenUsersScreen from '../components/auth/ForbiddenUsersScreen';
import { EmptyState, ErrorState, LoadingState } from '../components/DataState';
import { DataTable } from '../components/DataTable';
import { Banner, Button, Chip, Select } from '../components/ui';
import CreateUserModal from '../components/users/CreateUserModal';
import ResetPasswordModal from '../components/users/ResetPasswordModal';
import {
  useCreateUser,
  useResetUserPassword,
  useUpdateUser,
  useUsers
} from '../hooks/useUsers';
import { getApiErrorMessage } from '../services/api.client';
import { USER_ROLE_LABELS, USER_ROLES } from '../constants/enums';
import { colors, fontStack } from '../constants/design-tokens';
import { ROUTES } from '../constants/routes';

/** 时间统一按中文区域格式展示；null / 非法值显示 '—'（FS：上次登录、创建时间）。 */
function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatRole(role) {
  return USER_ROLE_LABELS[role] || role;
}

export default function AccountUsers() {
  const navigate = useNavigate();
  const { user, isAdmin, updateSessionUser } = useAuth();
  // 非 admin 不发必然 403 的列表请求（403 屏由本页渲染，见下方角色守卫）
  const { data: users, isLoading, isError, refetch } = useUsers({ enabled: isAdmin });
  const createUser = useCreateUser();
  const updateUser = useUpdateUser();
  const resetPassword = useResetUserPassword();

  const [createOpen, setCreateOpen] = useState(false);
  const [resetTarget, setResetTarget] = useState(null);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  // 唯一启用 admin 守护的判断基于服务端列表事实（D-9），不依赖本地推断
  const activeAdminCount = users.filter((item) => item.active && item.role === 'admin').length;
  const onlyOneActiveAdmin = activeAdminCount <= 1;

  const clearFeedback = () => {
    setNotice('');
    setActionError('');
  };

  const handleRefresh = async () => {
    clearFeedback();
    setRefreshing(true);
    try {
      await refetch();
    } finally {
      setRefreshing(false);
    }
  };

  const handleCreateUser = async (payload) => {
    // 失败时抛出，由 CreateUserModal 展示后端 message（如 USERNAME_TAKEN）
    await createUser.mutateAsync(payload);
    setCreateOpen(false);
    setNotice('已创建用户，对方首次登录需改密');
  };

  const handleResetPassword = async (newPassword) => {
    // 失败时抛出，由 ResetPasswordModal 展示后端 message（如 SELF_RESET_FORBIDDEN）
    await resetPassword.mutateAsync({ id: resetTarget.id, newPassword });
    setResetTarget(null);
    setNotice('已重置密码，该用户全部会话已失效，下次登录必须改密');
  };

  const handleRoleChange = async (target, nextRole) => {
    if (nextRole === target.role) return;
    clearFeedback();
    const isSelf = String(target.id) === String(user?.id);
    try {
      await updateUser.mutateAsync({ id: target.id, patch: { role: nextRole } });
      if (isSelf) {
        // 权限即时生效（D9）：同步会话快照 → 顶栏「系统设置」入口与本人页权限立即更新
        updateSessionUser({ role: nextRole });
        setNotice(`你的角色已改为「${formatRole(nextRole)}」，你已失去用户管理权限`);
      } else {
        setNotice(`「${target.username}」的角色已改为「${formatRole(nextRole)}」`);
      }
    } catch (error) {
      // 409 LAST_ADMIN_PROTECTED 等必须兜底展示，不得静默
      setActionError(getApiErrorMessage(error, '修改角色失败'));
    }
  };

  const handleToggleActive = async (target) => {
    clearFeedback();
    const nextActive = !target.active;
    try {
      await updateUser.mutateAsync({ id: target.id, patch: { active: nextActive } });
      setNotice(nextActive
        ? `已启用「${target.username}」`
        : `已停用「${target.username}」，其现有会话已失效`);
    } catch (error) {
      // 409 CANNOT_DEACTIVATE_SELF / LAST_ADMIN_PROTECTED 等必须兜底展示，不得静默
      setActionError(getApiErrorMessage(error, '操作失败'));
    }
  };

  // 角色守卫（U3-R5 / D6）：member 直访 URL → 403 说明屏，不是空白也不是静默
  if (!isAdmin) return <ForbiddenUsersScreen />;

  const openCreate = () => {
    clearFeedback();
    setCreateOpen(true);
  };

  // 每行的禁用判定（D-9）：停用 / 降级按钮的依据是服务端列表事实
  const rowState = (item) => {
    const isSelf = String(item.id) === String(user?.id);
    // 唯一启用 admin：停用 / 降级均禁用（D-9，按钮的判断依据是服务端列表事实）
    const isLastActiveAdmin = item.active && item.role === 'admin' && onlyOneActiveAdmin;
    const deactivateDisabled = item.active && (isSelf || isLastActiveAdmin);
    // 两个禁用条件可能同时成立（典型：唯一启用的 admin 就是自己）：
    // title 同时写明两条原因，避免「换一种说法就不提示」的静默感（D-9）。
    const deactivateReasons = [];
    if (isSelf) deactivateReasons.push('不能停用自己');
    if (isLastActiveAdmin) deactivateReasons.push('最后一个启用管理员，不可停用');
    const deactivateTitle = !item.active
      ? '启用该账号'
      : deactivateReasons.length > 0
        ? deactivateReasons.join('；')
        : '停用后该用户现有会话立即失效';
    return { isSelf, isLastActiveAdmin, deactivateDisabled, deactivateTitle };
  };

  const userColumns = [
    {
      key: 'username',
      title: '用户名',
      render: (item) => {
        const { isSelf } = rowState(item);
        return (
          <>
            <span style={{ fontWeight: 600 }}>{item.username}</span>
            {isSelf && (
              <span style={{ marginLeft: 8 }}>
                <Chip tone="gray">你</Chip>
              </span>
            )}
          </>
        );
      },
    },
    {
      key: 'role',
      title: '角色',
      render: (item) => (
        <>
          <Chip tone={item.role === 'admin' ? 'brand' : 'gray'}>{formatRole(item.role)}</Chip>
        </>
      ),
    },
    {
      key: 'active',
      title: '状态',
      render: (item) => (
        <>
          <Chip tone={item.active ? 'success' : 'gray'}>{item.active ? '启用' : '停用'}</Chip>
        </>
      ),
    },
    {
      key: 'lastLoginAt',
      title: '上次登录',
      nowrap: true,
      render: (item) => (
        <>
          <span style={{ color: colors.textSecondary }}>{formatDateTime(item.lastLoginAt)}</span>
        </>
      ),
    },
    {
      key: 'createdAt',
      title: '创建时间',
      nowrap: true,
      render: (item) => (
        <>
          <span style={{ color: colors.textSecondary }}>{formatDateTime(item.createdAt)}</span>
        </>
      ),
    },
    {
      key: 'mustChangePassword',
      title: '改密',
      render: (item) => (
        <>
          {item.mustChangePassword
            ? <Chip tone="warning">待改密</Chip>
            : <span style={{ color: colors.textMuted }}>—</span>}
        </>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      align: 'right',
      render: (item) => {
        const { isSelf, isLastActiveAdmin, deactivateDisabled, deactivateTitle } = rowState(item);
        return (
          <>
            <div className="flex items-center justify-end" style={{ gap: 6, flexWrap: 'wrap' }}>
              {/* D9：自己那一行不提供「重置密码」（会清掉自己全部会话），改为「改密码」走 /account */}
              {isSelf ? (
                <Button
                  size="sm"
                  onClick={() => navigate(ROUTES.ACCOUNT)}
                  title="重置自己的密码会清掉自己全部会话，请到账户页自助修改（D9）"
                >
                  改密码
                </Button>
              ) : (
                <Button
                  size="sm"
                  onClick={() => {
                    clearFeedback();
                    setResetTarget(item);
                  }}
                >
                  重置密码
                </Button>
              )}

              <Select
                size="sm"
                value={item.role}
                disabled={isLastActiveAdmin}
                title={isLastActiveAdmin ? '最后一个启用管理员，不可降级' : '修改角色'}
                aria-label={`修改 ${item.username} 的角色`}
                onChange={(event) => handleRoleChange(item, event.target.value)}
                options={USER_ROLES}
              />

              <Button
                size="sm"
                variant={item.active ? 'danger' : 'default'}
                onClick={() => handleToggleActive(item)}
                disabled={deactivateDisabled}
                title={deactivateTitle}
              >
                {item.active ? '停用' : '启用'}
              </Button>
            </div>
          </>
        );
      },
    },
  ];

  return (
    <div style={{ fontFamily: fontStack.sans, color: colors.textPrimary }}>
      {/* 页头：独立页面自有页头（D13） */}
      <div className="flex items-start justify-between" style={{ gap: 16, flexWrap: 'wrap' }}>
        <div>
          <p style={{ margin: 0, fontSize: 13, color: colors.textSecondary }}>
            账号仅由管理员创建；用户只可停用，不可删除
          </p>
        </div>
        <Button onClick={handleRefresh} disabled={refreshing} title="重新加载用户列表">
          {refreshing ? '刷新中…' : '↻ 刷新'}
        </Button>
      </div>

      {notice && (
        <Banner tone="success" className="mt-4" icon={<span aria-hidden="true">✅</span>}>{notice}</Banner>
      )}
      {actionError && (
        <Banner tone="danger" className="mt-4" icon={<span aria-hidden="true">⚠️</span>}>{actionError}</Banner>
      )}

      {/* 工具栏：始终可见 —— 加载失败 / 空列表时也能新建用户 */}
      <div
        className="flex items-center justify-between"
        style={{ gap: 12, flexWrap: 'wrap', marginTop: 18 }}
      >
        <Button variant="primary" onClick={openCreate}>＋ 新建用户</Button>
        {!isLoading && !isError && (
          <span style={{ fontSize: 13, color: colors.textSecondary }}>
            共 {users.length} 个账号 · 启用管理员 {activeAdminCount} 个
          </span>
        )}
      </div>

      <div style={{ marginTop: 12 }}>
        {isLoading ? <LoadingState />
          : isError ? <ErrorState />
            : users.length === 0 ? (
              <div>
                <EmptyState />
                <div style={{ marginTop: 10, textAlign: 'center' }}>
                  <Button variant="primary" onClick={openCreate}>＋ 新建用户</Button>
                </div>
              </div>
            ) : (
              <DataTable
                label="用户列表"
                rows={users}
                rowKey="id"
                minWidth={860}
                columns={userColumns}
              />
            )}
      </div>

      {/* 核心不变量提示条（FS §4.4 / §13.3-3）：明确告知「不会静默失败」 */}
      <Banner tone="warning" role="note" className="mt-4" icon={<span aria-hidden="true">🛡️</span>}>
        <b>系统不变量：</b>任意时刻至少有一个启用状态的管理员。停用/降级唯一管理员的操作按钮会被禁用并提示原因（不会静默失败）。
      </Banner>

      {createOpen && (
        <CreateUserModal onClose={() => setCreateOpen(false)} onSubmit={handleCreateUser} />
      )}
      {resetTarget && (
        <ResetPasswordModal
          user={resetTarget}
          onClose={() => setResetTarget(null)}
          onSubmit={handleResetPassword}
        />
      )}
    </div>
  );
}
