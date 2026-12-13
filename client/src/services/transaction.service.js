// 跨组合 / 组合内流水的只读查询。写入只在券商账户中进行，见 brokerageAccount.service.js（TASK-118）。
import { api } from './api.client';

function listResult(response) {
  return { data: response.data, pagination: response.pagination };
}

export async function getTransactions({ page = 1, pageSize = 20, portfolioId, sourceAccountId, symbol } = {}) {
  return listResult(await api.get('/transactions', {
    params: { page, pageSize, portfolioId, sourceAccountId, symbol }
  }));
}
export async function getPortfolioTransactions(portfolioId, { page = 1, pageSize = 50, symbol } = {}) {
  const response = await api.get(`/portfolios/${portfolioId}/transactions`, {
    params: { page, pageSize, symbol }
  });
  return listResult(response);
}
