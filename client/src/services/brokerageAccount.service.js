// TASK-117：券商账户 API。服务端资源名沿用 source-accounts（同一集合与 _id），界面一律称「券商账户」。
// 账户标识只在提交时发送，响应只有末 4 位。
import { api } from './api.client';

export const listBrokerageAccounts = async () => (await api.get('/source-accounts')).data;

export const getBrokerageAccount = async (id) => (await api.get(`/source-accounts/${id}`)).data;

export const createBrokerageAccount = async (payload) => (await api.post('/source-accounts', payload)).data;

export const updateBrokerageAccount = async (id, patch) => (await api.patch(`/source-accounts/${id}`, patch)).data;

// 删除账户与清空全部流水（#190）：两步式。先预览确认范围（含 scopeToken），再带令牌确认；空账户可不带令牌直接删除
export const previewDeleteBrokerageAccount = async (id) => (await api.post(`/source-accounts/${id}/delete/preview`)).data;

export const deleteBrokerageAccount = async (id, payload) => (await api.delete(`/source-accounts/${id}`, { data: payload })).data;

export const previewClearAccountLedger = async (id) => (await api.post(`/source-accounts/${id}/clear-ledger/preview`)).data;

export const clearAccountLedger = async (id, payload) => (await api.post(`/source-accounts/${id}/clear-ledger`, payload)).data;

// ── 账户账本（TASK-118）──
const ledgerPath = (accountId, txId) => `/source-accounts/${accountId}/transactions${txId ? `/${txId}` : ''}`;

export async function listAccountTransactions(accountId, { page, pageSize, fundingReason }) {
  const { data, pagination } = await api.get(ledgerPath(accountId), { params: { page, pageSize, fundingReason } });
  return { data, pagination };
}

export const getAccountTransaction = async (accountId, txId) => (await api.get(ledgerPath(accountId, txId))).data;

export const createAccountTransaction = async (accountId, payload) => (await api.post(ledgerPath(accountId), payload)).data;

export const updateAccountTransaction = async (accountId, txId, patch) => (await api.put(ledgerPath(accountId, txId), patch)).data;

export const recordFundingReason = async (accountId, payload) =>
  (await api.post(`${ledgerPath(accountId)}/funding-reason`, payload)).data;

export const deleteAccountTransaction = async (accountId, txId) => (await api.delete(ledgerPath(accountId, txId))).data;

// 证券划转（TASK-121）：accountId 为转出方；确认须带预览的 previewToken 与本次操作的 requestId
export const previewTransfer = async (accountId, payload) =>
  (await api.post(`/source-accounts/${accountId}/transfers/preview`, payload)).data;

export const confirmTransfer = async (accountId, payload) =>
  (await api.post(`/source-accounts/${accountId}/transfers`, payload)).data;

export const getAccountPositions = async accountId => (await api.get(`/source-accounts/${accountId}/positions`)).data;

export const getAccountCash = async accountId => (await api.get(`/source-accounts/${accountId}/cash`)).data;

// #180：账户最新人民币市值（与家庭总览同一取价、同一取汇率）
export const getAccountValuation = async accountId => (await api.get(`/source-accounts/${accountId}/valuation`)).data;

// #196：结单期初（服务端 #185）。没有期初时 GET 返回 data:null
export const getAccountOpening = async accountId => (await api.get(`/source-accounts/${accountId}/opening`)).data;
export const createAccountOpening = async (accountId, payload) => (await api.post(`/source-accounts/${accountId}/opening`, payload)).data;
export const correctAccountOpening = async (accountId, payload) => (await api.put(`/source-accounts/${accountId}/opening`, payload)).data;
export const reconcileAccountOpening = async (accountId, apply = false) =>
  (await api.post(`/source-accounts/${accountId}/opening/reconcile`, { apply })).data;
