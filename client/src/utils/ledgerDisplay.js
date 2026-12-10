// 账户账本金额与份额的展示：缺值一律「—」，不按 0 显示。
export function formatMoney(value) {
  return value === null || value === undefined
    ? '—'
    : value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatQuantity(value) {
  return value === null || value === undefined ? '—' : value.toLocaleString('zh-CN', { maximumFractionDigits: 8 });
}
