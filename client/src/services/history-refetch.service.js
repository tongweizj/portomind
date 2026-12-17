// #142 全历史重抓与旧价差异。
import { api } from './api.client';

export async function getHistoryRefetch(symbol) {
  return (await api.get('/history-refetch', { params: { symbol } })).data;
}

export async function submitHistoryRefetch(assetId) {
  return (await api.post('/history-refetch', { assetId })).data;
}

export async function retryHistoryRefetch(jobId) {
  return (await api.post(`/history-refetch/${jobId}/retry`)).data;
}

export async function listPriceDifferences(symbol) {
  return (await api.get('/price-differences', { params: { symbol } })).data;
}

export async function resolvePriceDifference(id, { action, expectedPrice }) {
  return (await api.post(`/price-differences/${id}/resolve`, { action, expectedPrice })).data;
}

// #144 重抓全部启用资产。名单由服务端固定。
export async function previewHistoryRefetchBatch() {
  return (await api.get('/history-refetch-batches/preview')).data;
}

export async function submitHistoryRefetchBatch() {
  return (await api.post('/history-refetch-batches', {})).data;
}

export async function retryHistoryRefetchBatch(runId) {
  return (await api.post(`/history-refetch-batches/${runId}/retry`)).data;
}
