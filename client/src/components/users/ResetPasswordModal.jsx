// src/components/users/ResetPasswordModal.jsx
// TASK-058 U3：重置他人密码弹窗（FS §4.4 / D9）。
// - 只能重置「他人」：自己那一行不提供本入口，自助改密走 /account（页面保证，弹窗内再写明约束）；
// - 成功后服务端删除目标用户全部会话 + 置 mustChangePassword=true；
// - 失败展示后端 message（如 SELF_RESET_FORBIDDEN）。
import { useState } from 'react';
import { getApiErrorMessage } from '../../services/api.client';
import { Banner, Button, Field, Input, Modal } from '../ui';

// 与 FS §8 一致：8–72 个字符
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 72;

/**
 * @param {{id: string, username: string}} user 被重置密码的目标用户（页面保证不是自己）
 * @param {() => void} onClose 关闭弹窗
 * @param {(newPassword: string) => Promise<void>} onSubmit
 *        由页面执行 mutateAsync；成功时页面负责关闭弹窗，失败时抛回本组件展示 message。
 */
export default function ResetPasswordModal({ user, onClose, onSubmit }) {
  const [newPassword, setNewPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (submitting) return;
    setError('');
    if (newPassword.length < PASSWORD_MIN_LENGTH || newPassword.length > PASSWORD_MAX_LENGTH) {
      setError(`新密码需为 ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} 个字符`);
      return;
    }
    setSubmitting(true);
    try {
      await onSubmit(newPassword);
    } catch (requestError) {
      setError(getApiErrorMessage(requestError, '重置密码失败'));
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={`重置密码 · ${user.username}`}
      width={420}
      onClose={onClose}
      onSubmit={handleSubmit}
      dismissible={!submitting}
      footer={(
        <>
          <Button onClick={onClose} disabled={submitting}>取消</Button>
          <Button type="submit" variant="primary" disabled={submitting}>
            {submitting ? '重置中…' : '重置'}
          </Button>
        </>
      )}
    >
      <Field
        label="新密码"
        htmlFor="reset-password-value"
        hint={<>重置后该用户全部会话立即失效，下次登录必须改密。<b>不能重置自己的密码</b>——请到「账户设置」自助修改。</>}
      >
        <Input
          id="reset-password-value"
          name="newPassword"
          type="password"
          autoComplete="new-password"
          autoFocus
          block
          value={newPassword}
          onChange={(event) => setNewPassword(event.target.value)}
          placeholder="8–72 个字符"
        />
      </Field>

      {error && <Banner tone="danger">{error}</Banner>}
    </Modal>
  );
}
