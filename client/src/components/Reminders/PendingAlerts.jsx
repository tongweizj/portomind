// 待处理提醒（#247）：承接原 Dashboard 的事件列表、筛选、已读/忽略与对象跳转。
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../DataState';
import { Segmented, Select } from '../ui';
import { usePortfolios } from '../../hooks/usePortfolios';
import { useAlertEvents, useMarkAlertEventRead } from '../../hooks/useAlerts';
import { LOG_TAB_ALERTS, LOG_TAB_PARAM, REMINDER_VIEW_PARAM } from '../../constants/logTabs';
import AlertEventCard from './AlertEventCard';

export default function PendingAlerts() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [statusFilter, setStatusFilter] = useState('unread');
  const portfolioFilter = searchParams.get('portfolioId') || '';
  const { data: portfolios = [] } = usePortfolios();
  const { data: events = [], isLoading, isError } = useAlertEvents({
    status: statusFilter === 'all' ? undefined : statusFilter,
    portfolioId: portfolioFilter || undefined,
    pageSize: 50,
  });
  const markRead = useMarkAlertEventRead();
  const eventList = useMemo(() => (Array.isArray(events) ? events : []), [events]);

  const selectPortfolio = (value) => {
    const next = new URLSearchParams(searchParams);
    next.set(LOG_TAB_PARAM, LOG_TAB_ALERTS);
    next.set(REMINDER_VIEW_PARAM, 'pending');
    if (value) next.set('portfolioId', value);
    else next.delete('portfolioId');
    setSearchParams(next, { replace: true });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          role="group"
          label="提醒状态"
          value={statusFilter}
          onChange={setStatusFilter}
          items={[{ key: 'unread', label: '未读' }, { key: 'all', label: '全部' }]}
        />
        <Select aria-label="组合筛选" value={portfolioFilter} onChange={event => selectPortfolio(event.target.value)}>
          <option value="">全部组合</option>
          {portfolios.map(portfolio => (
            <option key={portfolio._id} value={portfolio._id}>{portfolio.name}</option>
          ))}
        </Select>
      </div>
      {isLoading ? <LoadingState />
        : isError ? <ErrorState />
          : eventList.length === 0 ? <EmptyState />
            : (
              <div className="space-y-3">
                {eventList.map(event => (
                  <AlertEventCard
                    key={event._id}
                    event={event}
                    onRead={(id, status) => markRead.mutate({ id, status })}
                    onDismiss={(id, status) => markRead.mutate({ id, status })}
                  />
                ))}
              </div>
            )}
    </div>
  );
}
