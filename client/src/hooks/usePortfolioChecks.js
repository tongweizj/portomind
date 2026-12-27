// #262：操作建议页摘要、检查记录列表/详情与手动检查 mutation。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getCheckRecord,
  getOperationAdviceSummary,
  listCheckRecords,
  runManualCheck,
} from '../services/checkRecord.service';

export function useOperationAdviceSummary(portfolioId) {
  return useQuery({
    queryKey: ['portfolio-check-summary', portfolioId],
    queryFn: () => getOperationAdviceSummary(portfolioId),
    enabled: Boolean(portfolioId),
    staleTime: 0,
    retry: 1,
  });
}

export function useCheckRecords(portfolioId) {
  return useQuery({
    queryKey: ['portfolio-check-records', portfolioId],
    queryFn: () => listCheckRecords(portfolioId, { page: 1, pageSize: 100 }),
    enabled: Boolean(portfolioId),
    staleTime: 0,
    retry: 1,
  });
}

export function useCheckRecord(portfolioId, recordId) {
  return useQuery({
    queryKey: ['portfolio-check-record', portfolioId, recordId],
    queryFn: () => getCheckRecord(portfolioId, recordId),
    enabled: Boolean(portfolioId && recordId),
    staleTime: 0,
    retry: 1,
  });
}

export function useRunManualCheck(portfolioId) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => runManualCheck(portfolioId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['portfolio-check-records', portfolioId] });
      queryClient.invalidateQueries({ queryKey: ['portfolio-check-summary', portfolioId] });
    },
  });
}
