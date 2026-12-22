// 家庭总览「组合与券商账户」概要与账户详情摘要的展示口径。金额与分组全部来自服务端，这里只做文案与计数，不折算、不舍入。
// 本文件保持无依赖，便于 node --test 直接引用。

export const INCOMPLETE_TEXT = '—（估值不完整）';

/** 人民币金额：¥ + 千分位 + 固定两位小数（逐户行与小计需要显示 ¥100.00）；缺项「—」。 */
export function formatCnyFixed(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return `¥${Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** 账户行 / 账户摘要的金额：估值不完整时显示「—（估值不完整）」，不显示可估值部分，避免误当成全额。 */
export function accountAmountText({ cnyValue, incomplete }) {
  return incomplete || cnyValue == null ? INCOMPLETE_TEXT : formatCnyFixed(cnyValue);
}

/** 组合小计：服务端在组合含缺项时给 null（沿用既有语义）。 */
export function groupSubtotalText(group) {
  return group.cnyValue == null ? INCOMPLETE_TEXT : formatCnyFixed(group.cnyValue);
}

/** 分成「真实组合」和「未分配」两部分；未分配排在表尾。组合总数 = 真实组合数（含仍有成员的归档组合，不含未分配）。 */
export function splitGroups(contributions = []) {
  const portfolios = contributions.filter(item => item.portfolioId);
  const unassigned = contributions.find(item => !item.portfolioId && item.accountCount > 0) || null;
  return { portfolios, unassigned, portfolioCount: portfolios.length };
}

export const groupTitle = group => `${group.name}${group.archived ? '（已归档）' : ''}`;
