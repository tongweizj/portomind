import { api } from './api.client';

// 交易日历：year / month 成对传入；都不传 = 最近 100 个自然日（由服务端按家庭时区判定今天）。
export async function getTradingCalendar({ year, month } = {}) {
  const params = year && month ? { year, month } : {};
  return (await api.get('/trading-calendar', { params })).data;
}
