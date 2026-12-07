// src/components/users/CreateUserModal.jsx
// TASK-058 U3：新建用户弹窗（FS §4.4 / U3-R2）。
// - 基于 ui/Modal（role="dialog" + aria-modal + Esc/焦点管理，D-10，不引入第三方弹窗库）；
// - 初始密码由管理员设定 → 服务端置 mustChangePassword=true，对方首次登录强制改密；
// - 失败一律展示后端 message（getApiErrorMessage）：如 USERNAME_TAKEN →「用户名已存在」。
import { useState } from 'react';
import { getApiErrorMessage } from '../../services/api.client';
import { USER_ROLES } from '../../constants/enums';
import { Banner, Button, Field, Input, Modal, Select } from '../ui';

// 与 shared/models/user.js 的 USERNAME_PATTERN 对齐：小写字母/数字开头，3–32 位，可含 _ . -
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
// 与 FS §8 一致：8–72 个字符（bcrypt 有效上限）
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 72;

/**
 * @param {() => void} onClose 关闭弹窗
 * @param {(payload: {username: string, password: string, role: string}) => Promise<void>} onSubmit
 *        由页面执行 mutateAsync；成功时页面负责关闭弹窗，失败时抛回本组件展示 message。
 */
export default function CreateUserModal({ onClose, onSubmit }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('member');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting) return;
    setError('');
    const normalizedUsername = username.trim().toLowerCase();
    if (!USERNAME_PATTERN.test(normalizedUsername)) {
      setError('用户名需为 3–32 位小写字母/数字，可含 _ . -，且以字母或数字开头');
      return;
    }
    if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
      setError(`初始密码需为 ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} 个字符`);
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit({ username: normalizedUsername, password, role });
    } catch (requestError) {
      setError(getApiErrorMessage(requestError, '创建用户失败'));
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title="新建用户"
      width={420}
      onClose={onClose}
      onSubmit={handleSubmit}
      dismissible={!submitting}
      footer={(
        <>
          <Button onClick={onClose} disabled={submitting}>取消</Button>
          <Button type="submit" variant="primary" disabled={submitting}>
            {submitting ? '创建中…' : '创建'}
          </Button>
        </>
      )}
    >
      <Field label="用户名" htmlFor="create-user-username">
        <Input
          id="create-user-username"
          name="username"
          type="text"
          autoComplete="off"
          autoFocus
          block
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          placeholder="小写字母/数字，3–32 位"
        />
      </Field>

      <Field label="初始密码" htmlFor="create-user-password">
        <Input
          id="create-user-password"
          name="password"
          type="password"
          autoComplete="new-password"
          block
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder="8–72 个字符"
        />
      </Field>

      <Field label="角色" htmlFor="create-user-role" hint="初始密码由管理员设定，对方首次登录需强制改密。">
        <Select
          id="create-user-role"
          name="role"
          block
          value={role}
          onChange={(event) => setRole(event.target.value)}
          options={USER_ROLES}
        />
      </Field>

      {error && <Banner tone="danger">{error}</Banner>}
    </Modal>
  );
}
