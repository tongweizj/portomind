// src/hooks/useTransactionImport.js
// 流水导入（Spec #93）相关的 TanStack Query hooks（代码审查 T7）：页面经 hook 调用
// services/transactionImport.service.js，不直接调用 service；写操作完成后按 queryKey 失效相关缓存。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  closeImportSession,
  commitImportSession,
  createImportSession,
  discardStagedTransfer,
  downloadSessionPendingCsv,
  getImportFormat,
  getImportSession,
  listImportSessions,
  listStagedTransfers,
  listSymbolMappings,
  removeSymbolMapping,
  saveSymbolMapping,
  reconcileSourceAccountCash,
  saveImportDecisions,
} from '../services/transactionImport.service';
import { invalidateLedgerReadings } from './useBrokerageAccounts';

export const IMPORT_QUERY_KEYS = Object.freeze({
  format: ['transaction-import', 'format'],
  stagedTransfers: ['transaction-import', 'staged-transfers'],
});

/** 导入格式说明（列、动作、上限、格式 / 二进制格式 / 可选时区） */
export function useImportFormat() {
  return useQuery({ queryKey: IMPORT_QUERY_KEYS.format, queryFn: getImportFormat, staleTime: Infinity, retry: 1 });
}

/** 暂存待配对的证券划转一端（TASK-099） */
export function useStagedTransfers() {
  return useQuery({ queryKey: IMPORT_QUERY_KEYS.stagedTransfers, queryFn: () => listStagedTransfers(), retry: 1 });
}

export function useDiscardStagedTransfer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: discardStagedTransfer,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: IMPORT_QUERY_KEYS.stagedTransfers }),
  });
}

// ── #194：可续办批次。页面不再持有原文件做预览 / 确认，一律经批次号 ──

const sessionsKey = accountId => ['transaction-import', 'sessions', accountId];

/** 账户下未关闭的历史批次（进行中 / 已完成） */
export function useImportSessions(accountId) {
  return useQuery({ queryKey: sessionsKey(accountId), queryFn: () => listImportSessions(accountId), enabled: Boolean(accountId), retry: 1 });
}

function useSessionMutation(accountId, mutationFn, { ledger = false } = {}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    // 批次进度、状态随每次操作变化；写入账本后账户账本与汇总也要刷新（含部分写入后的中断返回）
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: sessionsKey(accountId) });
      if (ledger) {
        invalidateLedgerReadings(queryClient);
        queryClient.invalidateQueries({ queryKey: IMPORT_QUERY_KEYS.stagedTransfers });
      }
    },
  });
}

/** 上传原文件创建批次并返回预览（原文件只上传这一次） */
export const useCreateImportSession = accountId => useSessionMutation(accountId, payload => createImportSession(accountId, payload));
/** 按批次号重算预览与逐行状态（重新打开 / 重新预览） */
export const useOpenImportSession = accountId => useSessionMutation(accountId, sessionId => getImportSession(accountId, sessionId));
/** 保存决议 / 映射 / 修正文件；已有确认范围随之失效 */
export const useSaveImportDecisions = accountId =>
  useSessionMutation(accountId, ({ sessionId, decisions }) => saveImportDecisions(accountId, sessionId, decisions));
/** 确认预览（带 previewToken）或按已有确认范围续办（空 body）；服务端分批写入并保存进度 */
export const useCommitImportSession = accountId =>
  useSessionMutation(accountId, ({ sessionId, body }) => commitImportSession(accountId, sessionId, body), { ledger: true });
export const useCloseImportSession = accountId => useSessionMutation(accountId, sessionId => closeImportSession(accountId, sessionId));
/** 从批次下载待处理 CSV（只读） */
export const useSessionPendingCsv = accountId => useMutation({ mutationFn: sessionId => downloadSessionPendingCsv(accountId, sessionId) });

// ── #195：已核实的标的映射。保存 / 删除会使同券商未结束批次的确认失效，故一并刷新批次列表 ──
const mappingsKey = (accountId, format) => ['transaction-import', 'symbol-mappings', accountId, format];

export function useSymbolMappings(accountId, format) {
  return useQuery({ queryKey: mappingsKey(accountId, format), queryFn: () => listSymbolMappings(accountId, format), enabled: Boolean(accountId && format), staleTime: 0, retry: 1 });
}

function useMappingMutation(accountId, mutationFn) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['transaction-import', 'symbol-mappings', accountId] });
      queryClient.invalidateQueries({ queryKey: sessionsKey(accountId) });
    },
  });
}
export const useSaveSymbolMapping = accountId => useMappingMutation(accountId, payload => saveSymbolMapping(accountId, payload));
export const useRemoveSymbolMapping = accountId => useMappingMutation(accountId, mappingId => removeSymbolMapping(accountId, mappingId));

/** 券商账户现金核对（TASK-103）：POST 只为携带用户填写的余额，不改任何数据 */
export function useCashReconciliation() {
  return useMutation({ mutationFn: ({ id, ...input }) => reconcileSourceAccountCash(id, input) });
}
