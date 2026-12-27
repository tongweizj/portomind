import { api } from './api.client';

export const createPortfolio = async (data) => (await api.post('/portfolios', data)).data;
export const getPortfolios = async ({ page = 1, pageSize = 100 } = {}) =>
  (await api.get('/portfolios', { params: { page, pageSize } })).data;
// 列表汇总（CM-12）：组合 + 每组合 { positionCount, marketValueByCurrency, drift }
// CM-20：默认排除已归档组合，includeArchived=true 时包含
export const getPortfoliosSummary = async ({ includeArchived = false } = {}) =>
  (await api.get('/portfolios/summary', { params: { includeArchived } })).data;
export const getPortfolio = async (id) => (await api.get(`/portfolios/${id}`)).data;
export const updatePortfolio = async (id, data) => (await api.put(`/portfolios/${id}`, data)).data;
export const deletePortfolio = async (id) => (await api.delete(`/portfolios/${id}`)).data;

// ── 成员账户（TASK-120）──
export const getPortfolioOverview = async (id) => (await api.get(`/portfolios/${id}/overview`)).data;
export const assignAccount = async (id, accountId, fromPortfolioId) =>
  (await api.put(`/portfolios/${id}/accounts/${accountId}`, { fromPortfolioId })).data;
export const removeAccount = async (id, accountId) => (await api.delete(`/portfolios/${id}/accounts/${accountId}`)).data;

export const getActualRatios = async (id, { level = 'asset' } = {}) =>
  (await api.get(`/portfolios/${id}/stats/actual-ratios`, { params: { level } })).data;
export const getRebalanceSettings = async (id) =>
  (await api.get(`/portfolios/${id}/rebalance-settings`)).data;
export const updateRebalanceSettings = async (id, settings) =>
  (await api.put(`/portfolios/${id}/rebalance-settings`, settings)).data;
// #260：策略设置（目标配置 + 触发条件一次读取 / 保存）
export const getPortfolioStrategy = async (id) => (await api.get(`/portfolios/${id}/strategy`)).data;
export const updatePortfolioStrategy = async (id, strategy) => (await api.put(`/portfolios/${id}/strategy`, strategy)).data;

// ── 持仓子资源（TASK-071 M5：由 position.service.js 原样并入，函数体与 URL 未变）──
export async function getPositions(
  portfolioId,
  { page = 1, pageSize = 20, symbol, sortBy, sortOrder } = {}
) {
  const response = await api.get(`/portfolios/${portfolioId}/stats/positions`, {
    params: { page, pageSize, symbol, sortBy, sortOrder }
  });
  return { data: response.data, pagination: response.pagination };
}

export async function getPositionHistory(portfolioId, { symbol, interval = 'day' } = {}) {
  const response = await api.get(`/portfolios/${portfolioId}/positions/history`, {
    params: { symbol: symbol === 'all' ? undefined : symbol, interval }
  });
  return response.data;
}
