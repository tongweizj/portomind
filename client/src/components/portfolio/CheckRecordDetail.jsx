// 检查记录详情（#262）：读取保存当时的快照，不按最新行情/配置重算。
// 复查动作与提示词分别在 #263 / #264 接入；本页先展示检查结果、触发原因、配置偏离与复查状态。
import { Link } from 'react-router';
import { ErrorState, LoadingState } from '../DataState';
import { useCheckRecord } from '../../hooks/usePortfolioChecks';
import { getApiErrorMessage } from '../../services/api.client';
import { ROUTES } from '../../constants/routes';
import {
  allocationRows,
  dateTimeParts,
  moneyText,
  percentText,
  reviewStatus,
  signedDeltaText,
  sourceLabel,
  triggerRows,
} from '../../utils/operationAdviceDisplay';
import './OperationAdvice.css';

export default function CheckRecordDetail({ portfolioId, recordId }) {
  const { data: record, isLoading, isError, error } = useCheckRecord(portfolioId, recordId);

  if (isLoading) return <LoadingState />;
  if (isError || !record) {
    return <ErrorState>{getApiErrorMessage(error, '加载检查记录失败')}</ErrorState>;
  }

  const snapshot = record.snapshot || {};
  const when = dateTimeParts(record.checkedAt, record.timeZone);
  const review = reviewStatus(record);
  const triggers = triggerRows(snapshot);
  const rows = allocationRows(snapshot);
  const manual = record.source === 'MANUAL';
  const max = Math.max(100, ...rows.map(row => Math.max(row.actual ?? 0, row.target ?? 0)));

  return (
    <div className="op-page">
      <Link to={ROUTES.PORTFOLIO_TAB(portfolioId, 'rebalance')} className="op-back">‹ 返回检查记录</Link>
      <div className="op-page-head">
        <div>
          <h2>检查记录详情</h2>
          <p>{sourceLabel(record.source)} · {when.date} {when.time} · {record.timeZone}</p>
        </div>
      </div>

      <section className="ui-card op-card" aria-labelledby="op-result-title">
        <div className="op-card-head">
          <div>
            <h3 id="op-result-title">{manual ? '检查结果' : '触发原因'}</h3>
            {!manual && record.title && <p>{record.title}</p>}
          </div>
          <span className={`op-pill ${review.key === 'reviewed' ? 'op-reviewed' : 'op-neutral'}`}>
            {review.key === 'reviewed' ? `已复查 · ${review.date}` : review.label}
          </span>
        </div>
        {manual && (
          <div className="op-readings">
            <span>配置偏离 <strong>{snapshot.verdict || record.verdict}</strong></span>
            <span>定期复查 <strong>{snapshot.review?.label || '—'}</strong></span>
          </div>
        )}
        {triggers.length > 0 && (
          <div className="op-table-scroll">
            <table className="op-trigger-table" aria-label="触发项">
              <thead>
                <tr>
                  <th scope="col">触发项</th>
                  <th scope="col">检查结果</th>
                  <th scope="col">触发条件</th>
                </tr>
              </thead>
              <tbody>
                {triggers.map((trigger, index) => (
                  <tr key={`${trigger.name}-${trigger.label || ''}-${index}`}>
                    <th scope="row">
                      {trigger.name}
                      {trigger.label && <small>{trigger.label}</small>}
                    </th>
                    <td>{trigger.reading}</td>
                    <td>{trigger.rule}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="ui-card op-card" aria-labelledby="op-allocation-title">
        <div className="op-card-head">
          <div>
            <h3 id="op-allocation-title">配置偏离</h3>
            <p>{when.date} {when.time} · {record.timeZone} · {snapshot.currency}</p>
          </div>
          <div className="op-legend">
            <span>实际占比</span>
            <span>目标占比</span>
          </div>
        </div>
        {!snapshot.hasTargets && (
          <div className="op-note">
            设置目标后可比较实际与目标占比。
            <Link to={ROUTES.PORTFOLIO_STRATEGY(portfolioId)} className="op-link">策略设置</Link>
          </div>
        )}
        {Array.isArray(snapshot.missing) && snapshot.missing.length > 0 && (
          <div className="op-note">
            <strong>暂无法判断配置偏离</strong>
            <p>
              {snapshot.missing.join('、')}。已知估值 {moneyText(snapshot.total, snapshot.currency)}，需补齐资料后才能计算实际占比。
            </p>
          </div>
        )}
        {rows.length === 0 ? (
          <div className="op-empty">
            <p>暂无成员账户或持仓，无法计算实际占比。</p>
          </div>
        ) : (
          <div className="op-table-scroll">
            <table className="op-table" aria-label="配置偏离">
              <thead>
                <tr>
                  <th scope="col">{snapshot.level === 'asset_class' ? '资产大类' : '资产'}</th>
                  <th scope="col">配置对比</th>
                  <th scope="col">实际占比</th>
                  <th scope="col">目标占比</th>
                  <th scope="col">绝对偏离</th>
                  <th scope="col">相对偏离</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <tr key={row.symbol}>
                    <th scope="row">
                      {row.name || row.symbol}
                      {row.market && <small>{row.symbol} · {row.market}</small>}
                    </th>
                    <td>
                      <div className="op-track" aria-hidden="true">
                        {row.actual != null && <i className="op-fill" style={{ width: `${(row.actual / max) * 100}%` }} />}
                        {row.target != null && <i className="op-target" style={{ left: `${Math.min(99, (row.target / max) * 100)}%` }} />}
                      </div>
                    </td>
                    <td><strong>{percentText(row.actual)}</strong></td>
                    <td>{percentText(row.target)}</td>
                    <td className={row.hits?.includes('absolute') ? 'op-hit' : ''}>
                      {signedDeltaText(row.delta)}
                      {row.hits?.includes('absolute') && <small>绝对偏离超阈</small>}
                    </td>
                    <td className={row.hits?.includes('relative') ? 'op-hit' : ''}>
                      {percentText(row.relative)}
                      {row.hits?.includes('relative') && <small>相对偏离超阈</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
