import { REBALANCE_STATUS_LABELS } from '../constants/enums';

/**
 * 记录的状态展示。superseded 由服务端给出：待确认但已被后续调仓取代的建议显示「已失效」。
 * 返回 { key, label }；key 供调用方选配色。
 */
export function rebalanceStatusDisplay(record) {
  if (record.superseded) return { key: 'SUPERSEDED', label: '已失效' };
  return { key: record.status, label: REBALANCE_STATUS_LABELS[record.status] || record.status };
}
