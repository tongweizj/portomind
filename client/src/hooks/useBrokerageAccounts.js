// src/hooks/useBrokerageAccounts.js
// TASK-117：券商账户的 Query + Mutation。详情 key 是列表 key 的前缀延伸，按列表 key 失效会连同详情一起刷新。
// 失败由页面 await mutateAsync 后展示服务端 message。
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  confirmTransfer,
  createAccountTransaction,
  createBrokerageAccount,
  clearAccountLedger,
  correctAccountOpening,
  createAccountOpening,
  getAccountOpening,
  reconcileAccountOpening,
  deleteAccountTransaction,
  recordFundingReason,
  deleteBrokerageAccount,
  getAccountCash,
  getAccountValuation,
  getAccountPositions,
  getAccountTransaction,
  getBrokerageAccount,
  listAccountTransactions,
  listBrokerageAccounts,
  previewClearAccountLedger,
  previewDeleteBrokerageAccount,
  previewTransfer,
  updateAccountTransaction,
  updateBrokerageAccount,
} from '../services/brokerageAccount.service';

export const BROKERAGE_ACCOUNTS_KEY = ['source-accounts'];

/** 全部券商账户（列表页、交易表来源列、现金核对共用） */
export function useBrokerageAccounts() {
  return useQuery({ queryKey: BROKERAGE_ACCOUNTS_KEY, queryFn: listBrokerageAccounts, staleTime: 1000 * 60, retry: 1 });
}

/** 单个账户（含 transactionCount） */
export function useBrokerageAccount(id) {
  return useQuery({
    queryKey: [...BROKERAGE_ACCOUNTS_KEY, id],
    queryFn: () => getBrokerageAccount(id),
    enabled: Boolean(id),
    retry: 1,
  });
}

/** 新建（无 id）或编辑 / 补齐资料（有 id） */
export function useSaveBrokerageAccount(id) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: payload => (id ? updateBrokerageAccount(id, payload) : createBrokerageAccount(payload)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: BROKERAGE_ACCOUNTS_KEY }),
  });
}

/**
 * 清空全部流水 / 删除账户（#190）的确认范围预览。key 不在账户 key 之下：
 * 删除成功后账户查询会被失效，不应连带对已删除的账户再请求一次必然 404 的预览。
 * 每次打开都重读（gcTime 0），不沿用旧令牌。
 */
export function useAccountScopePreview(accountId, mode, enabled = true) {
  return useQuery({
    queryKey: ['account-scope', accountId, mode],
    queryFn: () => (mode === 'delete' ? previewDeleteBrokerageAccount(accountId) : previewClearAccountLedger(accountId)),
    enabled: Boolean(accountId) && enabled,
    staleTime: 0,
    gcTime: 0,
    retry: 0,
    refetchOnWindowFocus: false,
  });
}

/** 带确认令牌执行清空或删除；成功后重读账户、流水、持仓、组合与家庭读数（删除时账户详情不再重读） */
export function useConfirmAccountScope(accountId, mode) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: payload => (mode === 'delete' ? deleteBrokerageAccount(accountId, payload) : clearAccountLedger(accountId, payload)),
    onSuccess: () => {
      if (mode === 'delete') {
        queryClient.removeQueries({ queryKey: [...BROKERAGE_ACCOUNTS_KEY, accountId] });
        queryClient.invalidateQueries({ queryKey: BROKERAGE_ACCOUNTS_KEY, exact: true });
        invalidateLedgerReadings(queryClient, { predicate: query => query.queryKey[0] !== BROKERAGE_ACCOUNTS_KEY[0] });
      } else {
        invalidateLedgerReadings(queryClient);
      }
    },
  });
}

// ── 账户账本（TASK-118）。key 都以账户详情 key 为前缀，写入后一次失效即可连同流水笔数一起刷新 ──

const ledgerQuery = (accountId, scope, queryFn, options) => ({
  queryKey: [...BROKERAGE_ACCOUNTS_KEY, accountId, ...scope],
  queryFn,
  enabled: Boolean(accountId),
  // 写入后返回账户页须读到最新账本（不沿用全局 60s staleTime）
  staleTime: 0,
  retry: 1,
  ...options,
});

export function useAccountTransactions(accountId, { page, pageSize, fundingReason }) {
  return useQuery(ledgerQuery(
    accountId, ['transactions', { page, pageSize, fundingReason }],
    () => listAccountTransactions(accountId, { page, pageSize, fundingReason }),
    // 只在同一账户内翻页时保留上一页，切换账户不显示前一个账户的流水
    { placeholderData: (previous, query) => (query?.queryKey[1] === accountId ? keepPreviousData(previous) : undefined) }
  ));
}

/** 编辑页用：gcTime 0，每次进入都以服务端当前值初始化表单 */
export function useAccountTransaction(accountId, txId) {
  return useQuery(ledgerQuery(
    accountId, ['transactions', txId],
    () => getAccountTransaction(accountId, txId),
    { enabled: Boolean(accountId && txId), gcTime: 0, refetchOnWindowFocus: false }
  ));
}

export function useAccountPositions(accountId) {
  return useQuery(ledgerQuery(accountId, ['positions'], () => getAccountPositions(accountId)));
}

export function useAccountCash(accountId) {
  return useQuery(ledgerQuery(accountId, ['cash'], () => getAccountCash(accountId)));
}

/**
 * 流水或账户归属变化后要重读的全部查询：账户（成对流水会改动另一个账户）、组合与家庭读数。
 * options 传给 invalidateQueries，如 { refetchType: 'none' } 只标记过期，等页面下次进入再读。
 */
export function invalidateLedgerReadings(queryClient, options) {
  for (const queryKey of [
    BROKERAGE_ACCOUNTS_KEY, ['portfolio'], ['portfolio-overview'], ['portfolio-transactions'], ['portfolios-summary'], ['family-summary']
  ]) {
    queryClient.invalidateQueries({ queryKey, ...options });
  }
}

function useLedgerMutation(mutationFn) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => invalidateLedgerReadings(queryClient),
  });
}

/** 新增（无 txId）或编辑（有 txId） */
export function useSaveAccountTransaction(accountId, txId) {
  return useLedgerMutation(payload => (txId
    ? updateAccountTransaction(accountId, txId, payload)
    : createAccountTransaction(accountId, payload)));
}

/** #175：批量补录资金原因 */
export function useRecordFundingReason(accountId) {
  return useLedgerMutation(payload => recordFundingReason(accountId, payload));
}

/** 删除；成对流水由服务端两端一起删除（Human 决定 10） */
export function useDeleteAccountTransaction(accountId) {
  return useLedgerMutation(txId => deleteAccountTransaction(accountId, txId));
}

/** 核对证券划转（只读） */
export function usePreviewTransfer(accountId) {
  return useMutation({ mutationFn: payload => previewTransfer(accountId, payload) });
}

/** 确认证券划转：两端账户一起写入 */
export function useConfirmTransfer(accountId) {
  return useLedgerMutation(payload => confirmTransfer(accountId, payload));
}

/** 账户最新人民币市值：key 在账户 key 之下，流水写入后随账本读数一起失效；计算时点以返回的 asOf 为准。 */
export function useAccountValuation(accountId) {
  return useQuery(ledgerQuery(accountId, ['valuation'], () => getAccountValuation(accountId)));
}

// ── #196：结单期初。录入 / 更正 / 取代都会改变持仓与现金读数，并使同账户未结束批次的确认失效，故按账本读数一起失效 ──
export function useAccountOpening(accountId) {
  return useQuery(ledgerQuery(accountId, ['opening'], () => getAccountOpening(accountId)));
}
export const useCreateOpening = accountId => useLedgerMutation(payload => createAccountOpening(accountId, payload));
export const useCorrectOpening = accountId => useLedgerMutation(payload => correctAccountOpening(accountId, payload));
/** 历史接续核对；apply 为 true 时（期初完整且逐项一致）服务端把期初改为已被历史取代 */
export const useReconcileOpening = accountId => useLedgerMutation(apply => reconcileAccountOpening(accountId, apply));
