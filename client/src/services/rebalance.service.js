import { api } from './api.client';

export const checkRebalance = async (portfolioId) =>
  (await api.post(`/portfolios/${portfolioId}/rebalance/check`)).data;

export const getSuggestions = async (portfolioId, { feeModel = {}, cashBudget = 0 } = {}) =>
  (await api.post(`/portfolios/${portfolioId}/rebalance/suggestions`, { feeModel, cashBudget })).data;

export async function getHistory(portfolioId, { page = 1, pageSize = 20 } = {}) {
  const response = await api.get(`/portfolios/${portfolioId}/rebalance/history`, {
    params: { page, pageSize }
  });
  return { data: response.data, pagination: response.pagination };
}

// 只改记录状态，不写流水（TASK-120）
export const markAdjusted = async (recordId) => (await api.post(`/rebalance/${recordId}/mark-adjusted`)).data;

export const unmarkAdjusted = async (recordId) => (await api.post(`/rebalance/${recordId}/unmark-adjusted`)).data;
