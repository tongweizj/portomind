// 手工补录与更正（#141）。写入走资产绑定端点。
import { api } from './api.client';

/** expectedPrice：页面所见的当日价格，补录传 null；不符时后端返回 409 PRICE_CHANGED。 */
export async function saveManualPrice(assetId, { date, price, expectedPrice }) {
  return (await api.post(`/assets/${assetId}/manual-prices`, { date, price, expectedPrice })).data;
}
