// src/hooks/useTransactionImport.js
// 流水导入（Spec #93）相关的 TanStack Query hooks（代码审查 T7）：页面经 hook 调用
// services/transactionImport.service.js，不直接调用 service；写操作完成后按 queryKey 失效相关缓存。
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  commitImport,
  discardStagedTransfer,
  downloadPendingCsv,
  getImportFormat,
  listStagedTransfers,
  previewImport,
  reconcileSourceAccountCash,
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

/** 预览（只读）：服务端重算完整批次 */
export function useImportPreview(accountId) {
  return useMutation({ mutationFn: payload => previewImport(accountId, payload) });
}

/** 下载待处理流水 CSV（只读：服务端重算预览并导出错误 / 待核对行） */
export function usePendingCsvDownload(accountId) {
  return useMutation({ mutationFn: payload => downloadPendingCsv(accountId, payload) });
}

/** 确认导入：成功后账户账本（含划转对端账户）、暂存划转与组合 / 家庭汇总都可能变化 */
export function useImportCommit(accountId) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: payload => commitImport(accountId, payload),
    onSuccess: () => {
      invalidateLedgerReadings(queryClient);
      queryClient.invalidateQueries({ queryKey: IMPORT_QUERY_KEYS.stagedTransfers });
    },
  });
}

/** 券商账户现金核对（TASK-103）：POST 只为携带用户填写的余额，不改任何数据 */
export function useCashReconciliation() {
  return useMutation({ mutationFn: ({ id, ...input }) => reconcileSourceAccountCash(id, input) });
}
