import { api } from './api.client';

// #262：操作建议 · 检查记录读取与手动检查
export const getOperationAdviceSummary = async (portfolioId) =>
  (await api.get(`/portfolios/${portfolioId}/check-records/summary`)).data;

export async function listCheckRecords(portfolioId, { page = 1, pageSize = 100 } = {}) {
  const response = await api.get(`/portfolios/${portfolioId}/check-records`, { params: { page, pageSize } });
  return { data: response.data, pagination: response.pagination };
}

export const getCheckRecord = async (portfolioId, recordId) =>
  (await api.get(`/portfolios/${portfolioId}/check-records/${recordId}`)).data;

export const runManualCheck = async (portfolioId) =>
  (await api.post(`/portfolios/${portfolioId}/check-records`)).data;
