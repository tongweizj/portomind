// src/pages/Account.jsx
// TASK-058 U2：账户页（FS §4.3 / §4.5 / §13.2 / U2-R4·R5）。
// - 身份区只读；改用户名即时更新顶栏身份行（无需刷新）；
// - 改密码需校验当前密码；成功后该账号其它会话失效（当前会话保留）；
// - 强制改密态（mustChangePassword=true）：隐藏「修改用户名」卡，改密表单上首屏，无可跳过入口。
// 注：D-1 —— 强制改密态也要求「当前密码」（服务端 changeOwnPassword 强制校验，不接受旁路）。
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useAuth } from '../components/auth/authContext';
import { changePassword, updateProfile } from '../services/auth.service';
import { getApiErrorMessage } from '../services/api.client';
import { USER_ROLE_LABELS } from '../constants/enums';
import { colors, radii, fontStack } from '../constants/design-tokens';
import { Banner, Button, Card, Chip, Field, Input } from '../components/ui';
import { ROUTES } from '../constants/routes';

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function Feedback({ error, success }) {
  if (!error && !success) return null;
  return <Banner tone={error ? 'danger' : 'success'} className="mb-3">{error || success}</Banner>;
}

export default function Account() {
  const { user, mustChangePassword, updateSessionUser } = useAuth();
  const navigate = useNavigate();
  const forced = Boolean(mustChangePassword);

  const [newUsername, setNewUsername] = useState(user?.username || '');
  const [nameError, setNameError] = useState('');
  const [nameSuccess, setNameSuccess] = useState('');
  const [savingName, setSavingName] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);

  if (!user) return null;

  const handleSaveUsername = async (event) => {
    event.preventDefault();
    if (savingName) return;
    setNameError('');
    setNameSuccess('');
    const nextUsername = newUsername.trim();
    if (!nextUsername) {
      setNameError('请输入新用户名');
      return;
    }
    if (nextUsername === user.username) {
      setNameError('新用户名与当前用户名相同');
      return;
    }
    setSavingName(true);
    try {
      const data = await updateProfile({ username: nextUsername });
      updateSessionUser({ username: data.user.username });
      setNewUsername(data.user.username);
      setNameSuccess('用户名已更新');
    } catch (requestError) {
      setNameError(getApiErrorMessage(requestError, '修改用户名失败'));
    } finally {
      setSavingName(false);
    }
  };

  const handleSavePassword = async (event) => {
    event.preventDefault();
    if (savingPassword) return;
    setPasswordError('');
    setPasswordSuccess('');
    if (!currentPassword) {
      setPasswordError(forced ? '请输入当前密码（管理员给你的初始密码）' : '请输入当前密码');
      return;
    }
    if (newPassword.length < 8 || newPassword.length > 72) {
      setPasswordError('新密码需为 8–72 个字符');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('两次输入的新密码不一致');
      return;
    }
    setSavingPassword(true);
    try {
      await changePassword({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      if (forced) {
        updateSessionUser({ mustChangePassword: false });
        navigate(ROUTES.DASHBOARD, { replace: true });
        return;
      }
      updateSessionUser({ mustChangePassword: false });
      setPasswordSuccess('密码已修改。该账号其他设备的会话已失效（当前会话保留）。');
    } catch (requestError) {
      setPasswordError(getApiErrorMessage(requestError, '修改密码失败'));
    } finally {
      setSavingPassword(false);
    }
  };

  return (
    <div style={{ fontFamily: fontStack.sans, maxWidth: 760 }}>
      {forced && (
        <div
          role="status"
          style={{
            display: 'flex',
            gap: 10,
            alignItems: 'flex-start',
            marginBottom: 16,
            padding: '12px 16px',
            borderRadius: radii.lg,
            border: `1px solid ${colors.warn}`,
            backgroundColor: colors.bgCard,
            fontSize: 13,
            lineHeight: 1.6,
            color: colors.textPrimary,
          }}
        >
          <span aria-hidden="true">🔒</span>
          <span>
            <b>首次登录需修改密码</b>{' '}除「修改密码」与顶栏下拉外，其余功能已锁定。
          </span>
        </div>
      )}

      <div style={{ marginBottom: 18 }}>
        <div style={{ fontSize: 13, color: colors.textSecondary }}>
          管理你的身份与登录信息{user.role === 'admin' ? '　·　账号与权限在顶栏下拉「系统设置」' : ''}
        </div>
      </div>

      {/* 身份（只读） */}
      <Card title="身份" subtitle="只读" className="mb-4">
          <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: '12px 14px', fontSize: 13, alignItems: 'center' }}>
            <span style={{ color: colors.textMuted }}>用户名</span>
            <span style={{ fontWeight: 600, color: colors.textPrimary }}>{user.username}</span>
            <span style={{ color: colors.textMuted }}>角色</span>
            <span>
              <Chip tone={user.role === 'admin' ? 'brand' : 'gray'}>
                {USER_ROLE_LABELS[user.role] || user.role}
              </Chip>
            </span>
            <span style={{ color: colors.textMuted }}>状态</span>
            <span><Chip tone="gray">启用</Chip></span>
            <span style={{ color: colors.textMuted }}>上次登录</span>
            <span style={{ fontWeight: 600, color: colors.textPrimary }}>{formatDateTime(user.lastLoginAt)}</span>
          </div>
      </Card>

      {/* 修改用户名（强制改密态隐藏：后端在强制改密期间只放行改密码/登出/查会话） */}
      {!forced && (
        <Card title="修改用户名" className="mb-4">
          <form onSubmit={handleSaveUsername} noValidate>
            <Feedback error={nameError} success={nameSuccess} />
            <Field label="新用户名" htmlFor="account-username" hint="唯一性校验；保存后当前会话保持有效、界面即时刷新。">
              <Input
                id="account-username"
                type="text"
                block
                value={newUsername}
                onChange={(event) => setNewUsername(event.target.value)}
                autoComplete="username"
              />
            </Field>
            <Button type="submit" disabled={savingName}>
              {savingName ? '保存中…' : '保存用户名'}
            </Button>
          </form>
        </Card>
      )}

      {/* 修改密码 */}
      <Card title="修改密码" subtitle={forced ? '必须优先完成' : '需校验当前密码'}>
        <form onSubmit={handleSavePassword} noValidate>
          <Feedback error={passwordError} success={passwordSuccess} />
          <Field
            label="当前密码"
            htmlFor="account-current-password"
            hint={forced ? '首次登录也需填写管理员给你的初始密码。' : undefined}
          >
            <Input
              id="account-current-password"
              type="password"
              block
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              autoComplete="current-password"
            />
          </Field>
          <Field label="新密码" htmlFor="account-new-password">
            <Input
              id="account-new-password"
              type="password"
              block
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              placeholder="8–72 字符"
              autoComplete="new-password"
            />
          </Field>
          <Field label="确认新密码" htmlFor="account-confirm-password">
            <Input
              id="account-confirm-password"
              type="password"
              block
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              autoComplete="new-password"
            />
          </Field>
          <Button type="submit" variant="primary" disabled={savingPassword}>
            {savingPassword ? '保存中…' : (forced ? '设定新密码并进入' : '保存密码')}
          </Button>
          <div className="ui-field-hint" style={{ marginTop: 10 }}>
            保存后，<b>该账号其他设备的会话立即失效</b>（当前会话保留）。
          </div>
        </form>
      </Card>
    </div>
  );
}
