// TASK-094：流水导入 API（券商账户资料见 brokerageAccount.service.js）。
// 客户端只读取文件文本并转交服务端；解析、列映射应用、匹配与校验全部在服务端（shared）完成。
import { api } from './api.client';

// 完整批次预览 / 500 行确认可能超过默认 15s 超时
const IMPORT_TIMEOUT_MS = 120000;

export async function downloadImportTemplate() {
  const text = await api.get('/transactions/import/template', { responseType: 'text', timeout: IMPORT_TIMEOUT_MS });
  return typeof text === 'string' ? text : String(text ?? '');
}

// 预览 / 确认只写入路径中的券商账户（TASK-119）
export const previewImport = async (accountId, payload) =>
  (await api.post(`/source-accounts/${accountId}/import/preview`, payload, { timeout: IMPORT_TIMEOUT_MS })).data;

export const commitImport = async (accountId, payload) =>
  (await api.post(`/source-accounts/${accountId}/import/commit`, payload, { timeout: IMPORT_TIMEOUT_MS })).data;

export const getImportFormat = async () => (await api.get('/transactions/import/format')).data;

// TASK-099：暂存待核对的证券划转一端（先到的一端）；放弃后需重新提供该端报表行
export const listStagedTransfers = async (params = {}) =>
  (await api.get('/transactions/import/transfers', { params })).data;

export const discardStagedTransfer = async (id) =>
  (await api.delete(`/transactions/import/transfers/${id}`)).data;

// TASK-103：按券商账户、币种核对已结算现金（期初 / 期末余额随请求提交，服务端不落库）
export const reconcileSourceAccountCash = async (id, { from, to, balances }) =>
  (await api.post(`/source-accounts/${id}/cash-reconciliation`, { from, to, balances })).data;
