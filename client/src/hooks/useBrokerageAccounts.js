// src/hooks/useBrokerageAccounts.js
// TASK-117：券商账户的 Query + Mutation。详情 key 是列表 key 的前缀延伸，按列表 key 失效会连同详情一起刷新。
// 失败由页面 await mutateAsync 后展示服务端 message。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createBrokerageAccount,
  deleteBrokerageAccount,
  getBrokerageAccount,
  listBrokerageAccounts,
  updateBrokerageAccount,
} from '../services/brokerageAccount.service';

export const BROKERAGE_ACCOUNTS_KEY = ['source-accounts'];

/** 全部券商账户（列表页、导入页选择、交易表来源列、现金核对共用） */
export function useBrokerageAccounts() {
  return useQuery({ queryKey: BROKERAGE_ACCOUNTS_KEY, queryFn: listBrokerageAccounts, staleTime: 1000 * 60, retry: 1 });
}

/** 单个账户（含 transactionCount） */
export function useBrokerageAccount(id) {
  return useQuery({
    queryKey: [...BROKERAGE_ACCOUNTS_KEY, id],
    queryFn: () => getBrokerageAccount(id),
    enabled: Boolean(id),
    retry: 1,
  });
}

/** 新建（无 id）或编辑 / 补齐资料（有 id） */
export function useSaveBrokerageAccount(id) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: payload => (id ? updateBrokerageAccount(id, payload) : createBrokerageAccount(payload)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: BROKERAGE_ACCOUNTS_KEY }),
  });
}

export function useDeleteBrokerageAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deleteBrokerageAccount,
    // 只失效列表：此时详情页仍挂载，连带失效会对已删除的账户再发一次必然 404 的请求
    onSuccess: () => queryClient.invalidateQueries({ queryKey: BROKERAGE_ACCOUNTS_KEY, exact: true }),
  });
}
