// src/hooks/usePortfolioMembers.js
// TASK-120：组合的成员账户与由成员汇总的概览。归属的唯一事实在券商账户上，成员列表由账户列表筛出，不另存一份。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { assignAccount, deletePortfolio, getPortfolioOverview, removeAccount } from '../services/portfolio.service';
import { invalidateLedgerReadings, useBrokerageAccounts } from './useBrokerageAccounts';

/** 组合当前成员（从全部账户中筛出），并返回全部账户供选择。 */
export function usePortfolioMembers(portfolioId) {
  const { data: accounts = [], isSuccess, isError, error } = useBrokerageAccounts();
  return { accounts, members: accounts.filter(account => account.portfolioId === portfolioId), isSuccess, isError, error };
}

/** 持仓、现金按币种的成员合计 */
export function usePortfolioOverview(portfolioId) {
  return useQuery({
    queryKey: ['portfolio-overview', portfolioId],
    queryFn: () => getPortfolioOverview(portfolioId),
    enabled: Boolean(portfolioId),
    staleTime: 0,
    retry: 1,
  });
}

function useMembershipMutation(mutationFn) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    // 失败也刷新：归属被他处改动时，界面须换成服务端的当前归属再让用户确认
    onSettled: () => invalidateLedgerReadings(queryClient),
  });
}

/** 加入 / 转入。fromPortfolioId 是用户确认时看到的原组合（未分配为 null）。 */
export function useAssignAccount(portfolioId) {
  return useMembershipMutation(({ accountId, fromPortfolioId }) => assignAccount(portfolioId, accountId, fromPortfolioId));
}

export function useRemoveAccount(portfolioId) {
  return useMembershipMutation(accountId => removeAccount(portfolioId, accountId));
}

export function useDeletePortfolio() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deletePortfolio,
    // 成功时详情页仍挂载：只标记过期，避免对已删除的组合再发一次必然 404 的请求
    onSettled: (data, error) => invalidateLedgerReadings(queryClient, error ? undefined : { refetchType: 'none' }),
  });
}
