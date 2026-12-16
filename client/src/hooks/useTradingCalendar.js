import { useQuery } from '@tanstack/react-query';
import { getTradingCalendar } from '../services/tradingCalendar.service';

export function useTradingCalendar({ year, month } = {}) {
  const { data = null, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['trading-calendar', year || null, month || null],
    queryFn: () => getTradingCalendar({ year, month }),
    // 今天、当日报价随时间变化，进入页面即重读
    staleTime: 0,
    retry: 1,
  });
  return { data, isLoading, isError, error, refetch };
}
