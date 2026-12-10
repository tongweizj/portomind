import { useContext, useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { Cell, Legend, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts';
import { EmptyState, ErrorState, LoadingState } from '../../components/DataState';
import { useBrokerageAccounts } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { getActualRatios } from '../../services/portfolio.service';
import {
  checkRebalance,
  executeSuggestions,
  getHistory,
  getSuggestions
} from '../../services/rebalance.service';
import { RebalanceTabContext } from './rebalanceTabContext';
import { DataTable } from '../DataTable';
import { TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { Banner, Button, Card, Input, Select } from '../ui';

export default function RebalanceSuggester() {
  const { id } = useParams();
  const { switchSubTab } = useContext(RebalanceTabContext);
  const [lastRun, setLastRun] = useState(null);
  const [actualRatios, setActualRatios] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [recordId, setRecordId] = useState('');
  const [funding, setFunding] = useState(null);
  const [warnings, setWarnings] = useState([]);
  const [feeModel, setFeeModel] = useState({ fixedFee: 0, ratioFee: 0, taxRate: 0 });
  const [cashBudget, setCashBudget] = useState(0);
  const [checkMessage, setCheckMessage] = useState('');
  const [thresholdDetails, setThresholdDetails] = useState([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [action, setAction] = useState('');
  const [actionError, setActionError] = useState('');
  // TASK-118：交易写入券商账户；组合有多个账户时由用户选择，只有一个时由服务端取它
  const { data: accounts = [] } = useBrokerageAccounts();
  const members = accounts.filter(account => account.portfolioId === id);
  const [accountId, setAccountId] = useState('');

  useEffect(() => {
    let active = true;
    setInitialLoading(true);
    setLoadError(false);
    Promise.all([getHistory(id, { page: 1, pageSize: 20 }), getActualRatios(id)])
      .then(([history, ratios]) => {
        if (!active) return;
        setLastRun(history.data.find(record => record.status === 'EXECUTED') || null);
        const pending = history.data.find(record => record.status === 'PENDING');
        if (pending) {
          setRecordId(pending._id);
          setSuggestions(pending.suggestions || []);
          setFunding(pending.funding || null);
          setWarnings(pending.warnings || []);
          setThresholdDetails(pending.thresholdDetails || []);
        }
        setActualRatios(ratios);
      })
      .catch(() => active && setLoadError(true))
      .finally(() => active && setInitialLoading(false));
    return () => { active = false; };
  }, [id]);

  const run = async (name, operation) => {
    setAction(name);
    setActionError('');
    try {
      await operation();
    } catch (error) {
      setActionError(getApiErrorMessage(error, '操作失败，请稍后重试'));
    } finally {
      setAction('');
    }
  };

  const handleCheck = () => run('check', async () => {
    const result = await checkRebalance(id);
    const thresholds = result.triggeredThresholds?.join('、');
    setThresholdDetails(result.details || []);
    setCheckMessage(result.needsRebalance
      ? `需要再平衡${thresholds ? `：${thresholds}` : ''}`
      : '当前不需要再平衡');
  });

  const handleSuggest = () => run('suggest', async () => {
    const result = await getSuggestions(id, { feeModel, cashBudget: Number(cashBudget) });
    setRecordId(result.recordId);
    setSuggestions(result.suggestions);
    setFunding(result.funding);
    setWarnings(result.warnings || []);
    setThresholdDetails(result.thresholdDetails || []);
  });

  const handleExecute = () => {
    if (!window.confirm('确认按“先卖后买”创建这些交易吗？')) return;
    run('execute', async () => {
      await executeSuggestions(id, recordId, suggestions, { sourceAccountId: accountId || undefined });
      switchSubTab('history');
    });
  };

  if (initialLoading) return <LoadingState />;
  if (loadError) return <ErrorState />;

  const chartCurrent = actualRatios.map(item => ({ name: `${item.symbol} (${item.currency})`, value: item.ratio }));
  const chartPost = suggestions.map(item => ({ name: item.symbol, value: item.postRebalanceRatio }));

  return (
    <section className="space-y-5">
      <h2 className="text-xl font-semibold">再平衡建议</h2>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-gray-600">
          最近执行：{lastRun ? `${lastRun.timestamp} (${lastRun.mode})` : '暂无记录'}
        </span>
        <Button variant="primary" onClick={handleCheck} disabled={Boolean(action)}>
          {action === 'check' ? '检查中…' : '检查再平衡'}
        </Button>
        <Button variant="primary" onClick={handleSuggest} disabled={Boolean(action)}>
          {action === 'suggest' ? '生成中…' : '生成建议'}
        </Button>
        {members.length > 1 && (
          <Select size="sm" value={accountId} onChange={event => setAccountId(event.target.value)} aria-label="执行交易的券商账户">
            <option value="">选择执行账户</option>
            {members.map(account => <option key={account.id} value={account.id}>{account.alias}</option>)}
          </Select>
        )}
        <Button
          variant="primary"
          onClick={handleExecute}
          disabled={Boolean(action) || suggestions.length === 0 || !recordId || (members.length > 1 && !accountId)}
        >
          {action === 'execute' ? '执行中…' : '执行建议'}
        </Button>
      </div>
      <Card bodyClassName="grid gap-3 sm:grid-cols-4">
        <label className="text-sm">可投入现金
          <Input block type="number" min="0" step="any" value={cashBudget}
            onChange={event => setCashBudget(event.target.value)} className="mt-1" />
        </label>
        <label className="text-sm">固定手续费
          <Input block type="number" min="0" step="any" value={feeModel.fixedFee}
            onChange={event => setFeeModel(value => ({ ...value, fixedFee: Number(event.target.value) }))}
            className="mt-1" />
        </label>
        <label className="text-sm">比例手续费（小数）
          <Input block type="number" min="0" max="1" step="any" value={feeModel.ratioFee}
            onChange={event => setFeeModel(value => ({ ...value, ratioFee: Number(event.target.value) }))}
            className="mt-1" />
        </label>
        <label className="text-sm">卖出税率（小数）
          <Input block type="number" min="0" max="1" step="any" value={feeModel.taxRate}
            onChange={event => setFeeModel(value => ({ ...value, taxRate: Number(event.target.value) }))}
            className="mt-1" />
        </label>
      </Card>
      {checkMessage && <Banner tone="info">{checkMessage}</Banner>}
      {actionError && <Banner tone="danger">{actionError}</Banner>}
      {recordId && <div className="text-sm text-gray-600">待确认记录：{recordId}</div>}
      {warnings.length > 0 && <Banner tone="warning">{warnings.join('；')}</Banner>}
      {funding && <div className="text-sm text-gray-600">
        卖出净所得 {Number(funding.saleProceeds || 0).toFixed(2)}；买入可用资金 {Number(funding.availableForBuys || 0).toFixed(2)}；剩余现金 {Number(funding.remainingCash || 0).toFixed(2)}
      </div>}
      {thresholdDetails.length > 0 && (
        <DataTable
          label="偏离明细"
          rows={thresholdDetails}
          rowKey="symbol"
          columns={[
            { key: 'symbol', title: '资产' },
            { key: 'targetRatio', title: '目标比例', align: 'right', render: d => `${Number(d.targetRatio).toFixed(2)}%` },
            { key: 'currentRatio', title: '当前比例', align: 'right', render: d => `${Number(d.currentRatio).toFixed(2)}%` },
            { key: 'absoluteDeviation', title: '绝对偏离', align: 'right', render: d => (d.absoluteDeviation == null ? '-' : `${Number(d.absoluteDeviation).toFixed(2)}%`) },
            { key: 'relativeDeviation', title: '相对偏离', align: 'right', render: d => (d.relativeDeviation == null ? '-' : `${Number(d.relativeDeviation).toFixed(2)}%`) },
            { key: 'triggered', title: '触发项', render: d => d.triggeredThresholds?.join('、') || '-' },
          ]}
        />
      )}

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="lg:col-span-2">
          {suggestions.length === 0 ? <EmptyState /> : (
            <DataTable
              label="再平衡建议"
              rows={suggestions}
              rowKey="symbol"
              columns={[
                { key: 'symbol', title: '资产' },
                { key: 'action', title: '方向', render: item => TRANSACTION_ACTION_LABELS[item.action] || item.action },
                { key: 'quantity', title: '数量', align: 'right' },
                { key: 'grossValue', title: '成交额', align: 'right', render: item => Number(item.grossValue).toFixed(2) },
                { key: 'estimatedFee', title: '手续费', align: 'right', render: item => Number(item.estimatedFee).toFixed(2) },
                { key: 'estimatedTax', title: '税费', align: 'right', render: item => Number(item.estimatedTax).toFixed(2) },
                { key: 'postRebalanceRatio', title: '调整后比例', align: 'right', render: item => `${Number(item.postRebalanceRatio).toFixed(2)}%` },
              ]}
            />
          )}
        </div>
        <Card>
          <ResponsiveContainer width="100%" height={260}>
            <PieChart>
              <Pie data={chartCurrent} dataKey="value" nameKey="name" innerRadius={35} outerRadius={55}>
                {chartCurrent.map(item => <Cell key={item.name} />)}
              </Pie>
              <Pie data={chartPost} dataKey="value" nameKey="name" innerRadius={65} outerRadius={85}>
                {chartPost.map(item => <Cell key={item.name} />)}
              </Pie>
              <Tooltip /><Legend />
            </PieChart>
          </ResponsiveContainer>
        </Card>
      </div>
    </section>
  );
}
