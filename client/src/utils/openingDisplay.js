// #196：结单期初的表单 ↔ 请求体转换与展示文案。覆盖口径、缺项与重放全部由服务端（#185）给出，这里不判断。
// 关键约束：留空的份额 / 成本 / 现金金额一律不发送（服务端记为缺项），绝不补 0。

export const COST_BASIS_TEXT = Object.freeze({
  asset_currency: '资产币种成本',
  other_currency: '折算账面成本（非资产币种）',
});
export const costBasisText = basis => COST_BASIS_TEXT[basis] || '成本缺失';

const num = value => {
  if (value === '' || value === null || value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/** 表单 → POST/PUT 请求体；空白字段省略（缺项），不补 0。 */
export function openingFormToPayload(form) {
  const evidence = {};
  const accountNumber = String(form.accountNumber || '').trim();
  if (accountNumber) evidence.accountNumber = accountNumber;
  if (String(form.documentLabel || '').trim()) evidence.documentLabel = form.documentLabel.trim();
  if (String(form.note || '').trim()) evidence.note = form.note.trim();
  const positions = (form.positions || []).filter(row => String(row.symbol || '').trim()).map(row => {
    const item = { symbol: row.symbol.trim() };
    if (num(row.quantity) !== undefined) item.quantity = num(row.quantity);
    const amount = num(row.costAmount);
    const currency = String(row.costCurrency || '').trim();
    if (amount !== undefined || currency) item.cost = { ...(amount !== undefined && { amount }), ...(currency && { currency }) };
    return item;
  });
  const cash = (form.cash || []).filter(row => String(row.currency || '').trim()).map(row => {
    const item = { currency: row.currency.trim() };
    if (num(row.amount) !== undefined) item.amount = num(row.amount);
    return item;
  });
  return {
    statementDate: form.statementDate,
    ...(Object.keys(evidence).length && { evidence }),
    positions, positionsComplete: Boolean(form.positionsComplete),
    cash, cashComplete: Boolean(form.cashComplete),
  };
}

const str = value => (value === null || value === undefined ? '' : String(value));

/** 已有期初 → 更正表单初值（账户号不回填，只存末 4 位）。 */
export function openingToForm(opening) {
  return {
    statementDate: opening.statementDate,
    accountNumber: '',
    documentLabel: opening.evidence?.documentLabel || '',
    note: opening.evidence?.note || '',
    positions: opening.positions.map(item => ({
      symbol: item.symbol, quantity: str(item.quantity), costAmount: str(item.cost?.amount), costCurrency: str(item.cost?.currency),
    })),
    cash: opening.cash.map(item => ({ currency: item.currency, amount: str(item.amount) })),
    positionsComplete: Boolean(opening.positionsComplete),
    cashComplete: Boolean(opening.cashComplete),
    reason: '',
  };
}

export const RECONCILE_STATUS_TEXT = Object.freeze({
  match: '一致', mismatch: '不一致', history_absent: '早期流水尚未补齐', history_invalid: '早期流水无法推算',
  statement_missing: '结单缺该项', cost_unverifiable: '成本无法核实', history_incomplete: '早期现金流水不完整',
});
export const reconcileStatusText = status => RECONCILE_STATUS_TEXT[status] || status;

/** 覆盖字段一行摘要：份额 / 现金各自完整与否，及缺项条数。 */
export function coverageSummary(opening) {
  const label = value => (value === 'complete' ? '完整' : '部分');
  const missing = opening.coverage?.missing?.length || 0;
  return `持仓${label(opening.coverage?.positions)} · 现金${label(opening.coverage?.cash)}${missing ? ` · 缺项 ${missing} 条` : ''}`;
}

// #219：更正草稿绑定「打开时」的期初版本。提交一律用草稿自带的 baseRevision，
// 绝不读取查询缓存里当前的 revision；后台刷新到新版本时草稿标记为过期，由用户主动重新加载。
export const openCorrectionDraft = opening => ({ baseRevision: opening.revision, initial: openingToForm(opening) });
export const isCorrectionDraftStale = (draft, opening) => Boolean(draft && opening && opening.revision !== draft.baseRevision);
export function correctionPayload(draft, body, reason) {
  return { ...body, baseRevision: draft.baseRevision, reason: String(reason || '').trim() };
}
