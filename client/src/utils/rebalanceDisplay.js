/** 生成于最近一次调仓之前的待确认建议已失效（服务端同样拒绝标记）。 */
export function isSuperseded(record, history) {
  return history.some(other => other.status === 'EXECUTED' && other.executedAt &&
    new Date(record.timestamp) <= new Date(other.executedAt));
}
