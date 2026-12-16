import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getTradingCalendar } from '../services/tradingCalendar.service';

// year / month 成对才算「选了月份」：query key、enabled 与 service 是否发参保持一致。
// 仅选年不选月时沿用最近 100 天的那条查询，不发新请求。
export function useTradingCalendar({ year, month } = {}) {
  const monthMode = Boolean(year && month);
  const { data = null, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['trading-calendar', monthMode ? String(year) : null, monthMode ? String(month) : null],
    queryFn: () => getTradingCalendar(monthMode ? { year, month } : {}),
    // 今天、当日报价随时间变化，进入页面即重读
    staleTime: 0,
    retry: 1,
    placeholderData: keepPreviousData,
  });
  return { data, isLoading, isError, error, refetch };
}
