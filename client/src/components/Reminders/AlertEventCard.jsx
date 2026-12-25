// 提醒事件卡片（原 Dashboard 私有组件抽出，#247 供待处理提醒复用）。
import { useNavigate } from 'react-router';
import { Check, EyeOff } from 'lucide-react';
import { ROUTES } from '../../constants/routes';

const LEVEL_STYLES = {
  info: 'border-blue-400',
  warning: 'border-amber-400',
  action: 'border-red-500',
};

const LEVEL_LABELS = { info: '信息', warning: '预警', action: '行动' };

function formatAlertTime(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  });
}

export default function AlertEventCard({ event, onRead, onDismiss }) {
  const navigate = useNavigate();
  const isUnread = event.status === 'unread';

  const handleJump = () => {
    if (event.symbol) {
      navigate(ROUTES.PRICE_HISTORY(event.symbol));
    } else if (event.portfolioId) {
      navigate(ROUTES.PORTFOLIO_TAB(event.portfolioId, 'rebalance'));
    }
  };

  return (
    <div className={`bg-white rounded-xl shadow-sm border-l-4 ${LEVEL_STYLES[event.level] || 'border-gray-300'} p-4 ${isUnread ? 'bg-white' : 'opacity-70'}`}>
      <div className="flex items-start justify-between gap-4">
        <div
          className="min-w-0 flex-1 cursor-pointer"
          onClick={handleJump}
          onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); handleJump(); } }}
          role="button"
          tabIndex={0}
        >
          <div className="flex items-center gap-2">
            {isUnread && <span className="w-2 h-2 rounded-full bg-red-500" />}
            <span className="text-sm font-medium text-gray-800">{event.title}</span>
            <span className={`text-xs px-1.5 py-0.5 rounded ${
              event.level === 'action' ? 'bg-red-50 text-red-700'
                : event.level === 'warning' ? 'bg-amber-50 text-amber-700'
                  : 'bg-blue-50 text-blue-700'
            }`}>{LEVEL_LABELS[event.level]}</span>
          </div>
          <p className="text-sm text-gray-600 mt-1">{event.content}</p>
          <p className="text-xs text-gray-400 mt-1">{formatAlertTime(event.triggeredAt)}{event.symbol ? ` · ${event.symbol}` : ''}</p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {isUnread ? (
            <button type="button" title="标记已读" aria-label={`标记已读：${event.title}`}
              onClick={() => onRead(event._id, 'read')}
              className="p-1.5 rounded hover:bg-gray-100 text-gray-500">
              <Check className="w-4 h-4" />
            </button>
          ) : null}
          <button type="button" title="忽略" aria-label={`忽略：${event.title}`}
            onClick={() => onDismiss(event._id, 'dismissed')}
            className="p-1.5 rounded hover:bg-gray-100 text-gray-400">
            <EyeOff className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
