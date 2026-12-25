// src/hooks/useFamily.js
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  getAnnualComparison,
  getFamilyDay,
  getFamilySummary,
  getFxRates,
  upsertFxRate,
  syncFxRates
} from '../services/family.service';

export function useFamilySummary() {
  const { data = null, isLoading, isError, refetch } = useQuery({
    queryKey: ['family-summary'],
    queryFn: getFamilySummary,
    // 总额随流水、归属、账户名与行情变化，进入页面即重读（不沿用全局 60s staleTime）
    staleTime: 0,
    retry: 1,
  });
  return { data, isLoading, isError, refetch };
}

// 不带日期时请求这个值，由服务端解析为最近一个已结束的家庭日（与 shared householdDay/day.js 的 LATEST_FINISHED 一致）
export const LATEST_FINISHED = 'latest-finished';

// #233：按日期分键，切换日期时不沿用上一日期的数据（迟到的旧响应只会写进旧日期的缓存）
export function useFamilyDay(date) {
  const { data = null, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['family-day', date],
    queryFn: () => getFamilyDay(date),
    enabled: Boolean(date),
    staleTime: 0,
    // 「最近已结束日」随日期推移而变：不留缓存，免得页面先拿到昨天解析出的旧日期并写回地址栏
    gcTime: date === LATEST_FINISHED ? 0 : undefined,
    retry: false,
  });
  return { data, isLoading, isError, error, refetch };
}

// #245：按年份查询年度比较；年份变化即重新读取，不沿用旧年份结果。
export function useAnnualComparison(year) {
  const { data = null, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['family-annual-comparison', year],
    queryFn: () => getAnnualComparison(year),
    enabled: Number.isInteger(year),
    staleTime: 0,
    retry: false,
  });
  return { data, isLoading, isError, error, refetch };
}

export function useFxRates() {
  const { data = [], isLoading, isError, refetch } = useQuery({
    queryKey: ['fx-rates'],
    queryFn: getFxRates,
    staleTime: 1000 * 60,
    retry: 1,
  });
  return { data, isLoading, isError, refetch };
}

export function useUpsertFxRate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ currency, data }) => upsertFxRate(currency, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fx-rates'] });
      queryClient.invalidateQueries({ queryKey: ['family-summary'] });
      queryClient.invalidateQueries({ queryKey: ['family-day'] });
    }
  });
}

export function useSyncFxRates() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: syncFxRates,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fx-rates'] });
      queryClient.invalidateQueries({ queryKey: ['family-summary'] });
      queryClient.invalidateQueries({ queryKey: ['family-day'] });
    }
  });
}
