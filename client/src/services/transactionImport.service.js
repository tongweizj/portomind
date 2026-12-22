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

// #169：下载待处理流水 CSV。入参与预览相同；服务端重算预览并导出全部错误 / 待核对行。
// 以文本接收，失败时错误体也是文本，需解析出 message / code 才能给用户明确提示（如 NO_PENDING_ROWS）。
export async function downloadPendingCsv(accountId, payload) {
  try {
    const text = await api.post(`/source-accounts/${accountId}/import/pending-csv`, payload, {
      responseType: 'text',
      timeout: IMPORT_TIMEOUT_MS,
    });
    return typeof text === 'string' ? text : String(text ?? '');
  } catch (error) {
    const raw = error.response?.data;
    try {
      const body = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (body?.message) error.apiMessage = body.message;
      if (body?.code) error.code = body.code;
      if (body?.traceId) error.traceId = body.traceId;
    } catch { /* 非 JSON 错误体：保留默认文案 */ }
    throw error;
  }
}

// #194：可续办的导入批次（服务端 #183）。原文件只在创建批次时上传一次；之后重开、决议、确认、下载都按批次号。
const sessionBase = (accountId, sessionId) =>
  `/source-accounts/${accountId}/import/sessions${sessionId ? `/${sessionId}` : ''}`;

export const createImportSession = async (accountId, payload) =>
  (await api.post(sessionBase(accountId), payload, { timeout: IMPORT_TIMEOUT_MS })).data;

export const listImportSessions = async (accountId) => (await api.get(sessionBase(accountId))).data;

export const getImportSession = async (accountId, sessionId) =>
  (await api.get(sessionBase(accountId, sessionId), { timeout: IMPORT_TIMEOUT_MS })).data;

export const saveImportDecisions = async (accountId, sessionId, decisions) =>
  (await api.put(`${sessionBase(accountId, sessionId)}/decisions`, decisions, { timeout: IMPORT_TIMEOUT_MS })).data;

// body 带 previewToken / ledgerFingerprint = 确认当前预览；空对象 = 按已有确认范围续办
export const commitImportSession = async (accountId, sessionId, body = {}) =>
  (await api.post(`${sessionBase(accountId, sessionId)}/commit`, body, { timeout: IMPORT_TIMEOUT_MS * 5 })).data;

export const closeImportSession = async (accountId, sessionId) =>
  (await api.delete(sessionBase(accountId, sessionId))).data;

export async function downloadSessionPendingCsv(accountId, sessionId) {
  try {
    const text = await api.get(`${sessionBase(accountId, sessionId)}/pending-csv`, { responseType: 'text', timeout: IMPORT_TIMEOUT_MS });
    return typeof text === 'string' ? text : String(text ?? '');
  } catch (error) {
    const raw = error.response?.data;
    try {
      const body = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (body?.message) error.apiMessage = body.message;
      if (body?.code) error.code = body.code;
      if (body?.traceId) error.traceId = body.traceId;
    } catch { /* 非 JSON 错误体：保留默认文案 */ }
    throw error;
  }
}

export const getImportFormat = async () => (await api.get('/transactions/import/format')).data;

// TASK-099：暂存待核对的证券划转一端（先到的一端）；放弃后需重新提供该端报表行
export const listStagedTransfers = async (params = {}) =>
  (await api.get('/transactions/import/transfers', { params })).data;

export const discardStagedTransfer = async (id) =>
  (await api.delete(`/transactions/import/transfers/${id}`)).data;

// TASK-103：按券商账户、币种核对已结算现金（期初 / 期末余额随请求提交，服务端不落库）
export const reconcileSourceAccountCash = async (id, { from, to, balances }) =>
  (await api.post(`/source-accounts/${id}/cash-reconciliation`, { from, to, balances })).data;

// #195：已核实的标的映射（服务端 #184），按账户所属券商 + 报表格式存储，同券商同格式后续批次自动复用
const mappingBase = accountId => `/source-accounts/${accountId}/import/symbol-mappings`;
export const listSymbolMappings = async (accountId, format) =>
  (await api.get(mappingBase(accountId), { params: format ? { format } : {} })).data;
export const saveSymbolMapping = async (accountId, payload) => (await api.put(mappingBase(accountId), payload)).data;
export const removeSymbolMapping = async (accountId, mappingId) => (await api.delete(`${mappingBase(accountId)}/${mappingId}`)).data;
