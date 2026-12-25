// 侧栏用户区通知铃铛（#247）：只统计 AlertEvent 未读数，默认打开待处理提醒。
import { useNavigate } from 'react-router';
import { Bell } from 'lucide-react';
import { useUnreadAlertCount } from '../../hooks/useAlerts';
import { useAuth } from '../auth/authContext';
import { colors, radii } from '../../constants/design-tokens';
import { ROUTES } from '../../constants/routes';

export default function NotificationBell() {
  const navigate = useNavigate();
  const { mustChangePassword } = useAuth();
  const { count } = useUnreadAlertCount({ enabled: !mustChangePassword });

  return (
    <button
      type="button"
      onClick={() => navigate(ROUTES.REMINDERS('pending'))}
      title="待处理提醒"
      aria-label={count > 0 ? `待处理提醒，${count} 条未读` : '待处理提醒'}
      className="relative flex shrink-0 items-center justify-center transition-colors"
      style={{
        width: 36,
        height: 36,
        borderRadius: radii.md,
        border: `1px solid ${colors.border}`,
        backgroundColor: colors.bgCard,
        cursor: 'pointer',
      }}
    >
      <Bell size={17} color={colors.textSecondary} />
      {count > 0 && (
        <span
          className="absolute flex items-center justify-center font-semibold"
          data-testid="unread-alert-count"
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
  );
}
