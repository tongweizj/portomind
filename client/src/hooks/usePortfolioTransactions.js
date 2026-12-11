// src/hooks/usePortfolioTransactions.js
// 组合内交易流水分页查询（只读；写入在券商账户中进行，TASK-118）。
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getPortfolioTransactions } from '../services/transaction.service';

export function usePortfolioTransactions(portfolioId, { page, pageSize }) {
  return useQuery({
    queryKey: ['portfolio-transactions', portfolioId, page, pageSize],
    queryFn: () => getPortfolioTransactions(portfolioId, { page, pageSize }),
    enabled: Boolean(portfolioId),
    placeholderData: keepPreviousData,
    // 导入或账户页写入后返回本页时须重新拉取（不沿用全局 60s staleTime）
    staleTime: 0,
    retry: 1,
  });
}
