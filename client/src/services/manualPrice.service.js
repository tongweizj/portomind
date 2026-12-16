// 手工补录与更正（#141）。资产按 symbol 在资产库中定位，写入走资产绑定端点。
import { api } from './api.client';
import { getAssets } from './asset.service';

export async function findAssetBySymbol(symbol) {
  const target = symbol.trim().toUpperCase();
  const { data } = await getAssets({ search: target, pageSize: 100 });
  return data.find(asset => asset.symbol === target) || null;
}

/** expectedPrice：页面所见的当日价格，补录传 null；不符时后端返回 409 PRICE_CHANGED。 */
export async function saveManualPrice(assetId, { date, price, expectedPrice }) {
  return (await api.post(`/assets/${assetId}/manual-prices`, { date, price, expectedPrice })).data;
}
