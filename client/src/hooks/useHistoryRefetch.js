// #142 / #144 全历史重抓、旧价差异与批量重抓的数据 hooks。
import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getHistoryRefetch,
  listPriceDifferences,
  previewHistoryRefetchBatch,
  resolvePriceDifference,
  retryHistoryRefetch,
  retryHistoryRefetchBatch,
  submitHistoryRefetch,
  submitHistoryRefetchBatch,
} from '../services/history-refetch.service';

const ACTIVE = new Set(['QUEUED', 'RUNNING']);

export const isActiveRefetch = status => ACTIVE.has(status);

export function useHistoryRefetch(symbol, { onPricesChanged } = {}) {
  const queryClient = useQueryClient();
  const jobKey = ['history-refetch', symbol];
  const differenceKey = ['price-differences', symbol];

  const located = useQuery({
    queryKey: jobKey,
    queryFn: () => getHistoryRefetch(symbol),
    retry: false,
    refetchInterval: query => (ACTIVE.has(query.state.data?.job?.status) ? 3000 : false),
  });
  const differences = useQuery({ queryKey: differenceKey, queryFn: () => listPriceDifferences(symbol), retry: false });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: jobKey });
    queryClient.invalidateQueries({ queryKey: differenceKey });
  };
  const submit = useMutation({ mutationFn: submitHistoryRefetch, onSettled: refresh });
  const retry = useMutation({ mutationFn: retryHistoryRefetch, onSettled: refresh });
  const resolve = useMutation({
    mutationFn: ({ id, ...body }) => resolvePriceDifference(id, body),
    onSuccess: () => onPricesChanged?.(),
    onSettled: refresh,
  });

  const status = located.data?.job?.status;
  const previousStatus = useRef(status);
  useEffect(() => {
    // 任务由进行中转为结束时，价格与差异已更新。
    const finished = ACTIVE.has(previousStatus.current) && status && !ACTIVE.has(status);
    previousStatus.current = status;
    if (!finished) return;
    queryClient.invalidateQueries({ queryKey: ['price-differences', symbol] });
    onPricesChanged?.();
  }, [status, symbol, queryClient, onPricesChanged]);

  return { located, differences, submit, retry, resolve };
}

export function useHistoryRefetchBatch() {
  const queryClient = useQueryClient();
  const preview = useMutation({ mutationFn: previewHistoryRefetchBatch });
  const submit = useMutation({
    mutationFn: submitHistoryRefetchBatch,
    onSuccess: () => {
      preview.reset();
      queryClient.invalidateQueries({ queryKey: ['ops-center-task-records'] });
    }
  });
  return { preview, submit };
}

export function useRetryHistoryRefetchBatch() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: retryHistoryRefetchBatch,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['ops-center-task-records'] })
  });
}
