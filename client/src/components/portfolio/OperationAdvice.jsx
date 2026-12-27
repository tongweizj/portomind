// 操作建议页（#262，对齐 v1.4 portfolio-detail.html#rebalance / rebalance.js）：
// 页首摘要 + 检查记录列表；点击整行进入当次检查记录详情。
// 数据读取真实检查记录（手动检查生成）；真实复查状态/日期由 #263 接入，最近一次提醒与日终记录由 #265 接入。
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../DataState';
import { useCheckRecords, useOperationAdviceSummary, useRunManualCheck } from '../../hooks/usePortfolioChecks';
import { getApiErrorMessage } from '../../services/api.client';
import { ROUTES } from '../../constants/routes';
import { Banner, Button } from '../ui';
import { dateTimeParts, reasonSummary, reviewStatus, sourceLabel } from '../../utils/operationAdviceDisplay';
import CheckRecordDetail from './CheckRecordDetail';
import './OperationAdvice.css';

function OperationAdviceOverview({ portfolioId }) {
  const summaryQuery = useOperationAdviceSummary(portfolioId);
  const recordsQuery = useCheckRecords(portfolioId);
  const runCheck = useRunManualCheck(portfolioId);
  const [status, setStatus] = useState('');
  const [actionError, setActionError] = useState('');

  if (summaryQuery.isLoading || recordsQuery.isLoading) return <LoadingState />;
  if (summaryQuery.isError || recordsQuery.isError) {
    return <ErrorState>{getApiErrorMessage(summaryQuery.error || recordsQuery.error, '加载操作建议失败')}</ErrorState>;
  }

  const summary = summaryQuery.data;
  const records = recordsQuery.data?.data || [];
  const timeZone = summary?.timeZone || 'America/Toronto';
  const latest = summary?.latestReminder;

  const handleCheck = async () => {
    setStatus('');
    setActionError('');
    try {
      await runCheck.mutateAsync();
      setStatus('已新增一条检查记录');
    } catch (error) {
      setActionError(getApiErrorMessage(error, '检查配置偏离失败'));
    }
  };

  return (
    <div className="op-page">
      <div className="op-page-head">
        <div>
          <h2>操作建议</h2>
          <p>按家庭时区日终巡检 · {timeZone}</p>
        </div>
        <div className="op-actions">
          <Button to={ROUTES.PORTFOLIO_STRATEGY(portfolioId)}>策略设置</Button>
          <Button variant="primary" onClick={handleCheck} disabled={runCheck.isPending}>
            {runCheck.isPending ? '检查中…' : '检查配置偏离'}
          </Button>
        </div>
      </div>

      <dl className="op-summary" aria-label="操作建议摘要">
        <div>
          <dt>目标配置</dt>
          <dd>{summary?.targetConfig?.label || '—'}</dd>
          <small>{summary?.targetConfig?.note || ''}</small>
        </div>
        <div>
          <dt>定期复查</dt>
          <dd>{summary?.review?.label || '—'}</dd>
          <small>{summary?.review?.note || ''}</small>
        </div>
        <div>
          <dt>最近一次再平衡提醒</dt>
          <dd>{latest ? dateTimeParts(latest.checkedAt, timeZone).date : '暂无记录'}</dd>
          <small>{latest ? latest.title : '符合条件时将在这里显示'}</small>
        </div>
      </dl>

      {actionError && <Banner tone="danger">{actionError}</Banner>}

      <section className="ui-card op-card" aria-labelledby="op-records-title">
        <div className="op-card-head">
          <div>
            <h3 id="op-records-title">检查记录</h3>
            <p>手动检查与日终巡检提醒，按时间倒序</p>
          </div>
        </div>
        {records.length > 0 ? (
          <ul className="op-records">
            {records.map(record => {
              const when = dateTimeParts(record.checkedAt, record.timeZone || timeZone);
              const review = reviewStatus(record);
              return (
                <li key={record.id}>
                  <Link to={ROUTES.PORTFOLIO_CHECK_RECORD(portfolioId, record.id)} className="op-record">
                    <time className="op-record-time" dateTime={record.checkedAt}>
                      {when.date}
                      <small>{when.time} · {sourceLabel(record.source)}</small>
                    </time>
                    <span className="op-record-copy">
                      <strong>{record.title}</strong>
                      <small>{reasonSummary(record)}</small>
                    </span>
                    <span className={`op-pill ${review.key === 'reviewed' ? 'op-reviewed' : 'op-neutral'}`}>
                      {review.label}
                    </span>
                    <span className="op-chevron" aria-hidden="true">›</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="op-empty">
            <h4>暂无检查记录</h4>
            <p>
              {summary?.targetConfig?.configured
                ? '手动检查或后台触发提醒后，记录会出现在这里。'
                : '可手动检查实际配置，设置目标后也可收到偏离提醒。'}
            </p>
            {!summary?.targetConfig?.configured && (
              <Button to={ROUTES.PORTFOLIO_STRATEGY(portfolioId)}>设置目标配置</Button>
            )}
          </div>
        )}
      </section>

      <div className="op-status" role="status">{status}</div>
    </div>
  );
}

export default function OperationAdvice() {
  const { id, recordId } = useParams();
  if (recordId) return <CheckRecordDetail portfolioId={id} recordId={recordId} />;
  return <OperationAdviceOverview portfolioId={id} />;
}
