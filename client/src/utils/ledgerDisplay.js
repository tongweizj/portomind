// 账户账本金额与份额的展示：缺值一律「—」，不按 0 显示。
import { CASH_MOVEMENT_ACTIONS, MANUAL_TRANSACTION_ACTIONS } from '../constants/enums.js';

// 可编辑的流水：手动开放的动作；导入写入的现金划入 / 划出是报表事实，只读（服务端同一口径）。
export function isEditableTransaction(tx) {
  return MANUAL_TRANSACTION_ACTIONS.includes(tx.action)
    && !(CASH_MOVEMENT_ACTIONS.includes(tx.action) && tx.source?.kind === 'import');
}

export function formatMoney(value) {
  return value === null || value === undefined
    ? '—'
    : value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatQuantity(value) {
  return value === null || value === undefined ? '—' : value.toLocaleString('zh-CN', { maximumFractionDigits: 8 });
}
