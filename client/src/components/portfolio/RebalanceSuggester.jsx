import { useContext, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router';
import { Cell, Legend, Pie, PieChart, ResponsiveContainer, Tooltip } from 'recharts';
import { EmptyState, ErrorState, LoadingState } from '../../components/DataState';
import { invalidateLedgerReadings } from '../../hooks/useBrokerageAccounts';
import { usePortfolioOverview } from '../../hooks/usePortfolioMembers';
import { usePortfolio } from '../../hooks/usePortfolio';
import { getApiErrorMessage } from '../../services/api.client';
import { getActualRatios } from '../../services/portfolio.service';
import {
  checkRebalance,
  getHistory,
  getSuggestions,
  markAdjusted
} from '../../services/rebalance.service';
import { RebalanceTabContext } from './rebalanceTabContext';
import { DataTable } from '../DataTable';
import { TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { ROUTES } from '../../constants/routes';
import { lastRebalanceDateStr } from '../../utils/priceDisplay';
import PortfolioAccountGuide from '../brokerageAccount/PortfolioAccountGuide';
import StalePriceBanner from '../StalePriceBanner';
import { rebalanceWarningText } from '../../utils/priceFreshness';
import { Banner, Button, Card, Input } from '../ui';

// 这些情况下占比算不出来，不能说成「不需要再平衡」
const VALUATION_GAPS = {
  MISSING_MARKET_PRICE: '有持仓缺少最新价，无法判断偏离',
  SYMBOL_CURRENCY_CONFLICT: '同一标的有两个币种的持仓，无法判断偏离',
};

const percentText = value => (value == null ? '—' : `${Number(value).toFixed(2)}%`);

export default function RebalanceSuggester() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { switchSubTab } = useContext(RebalanceTabContext);
  const { data: overview } = usePortfolioOverview(id);
  const { data: portfolio } = usePortfolio(id);
  const hasTargets = Array.isArray(portfolio?.targets) && portfolio.targets.length > 0;
  const [actualRatios, setActualRatios] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [recordId, setRecordId] = useState('');
  const [funding, setFunding] = useState(null);
  const [warnings, setWarnings] = useState([]);
  const [targetStalePrices, setTargetStalePrices] = useState([]);
  const [feeModel, setFeeModel] = useState({ fixedFee: 0, ratioFee: 0, taxRate: 0 });
  const [cashBudget, setCashBudget] = useState(0);
  const [checkMessage, setCheckMessage] = useState('');
  const [thresholdDetails, setThresholdDetails] = useState([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [action, setAction] = useState('');
  const [actionError, setActionError] = useState('');
  const queryClient = useQueryClient();

  useEffect(() => {
    let active = true;
    setInitialLoading(true);
    setLoadError(false);
    Promise.all([getHistory(id, { page: 1, pageSize: 20 }), getActualRatios(id)])
      .then(([history, ratios]) => {
        if (!active) return;
        const pending = history.data.find(record => record.status === 'PENDING' && !record.superseded);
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
    const gap = VALUATION_GAPS[result.reasons?.find(reason => reason in VALUATION_GAPS)];
    const verdict = result.needsRebalance
      ? `需要再平衡${thresholds ? `：${thresholds}` : ''}`
      : gap ? '' : '当前不需要再平衡';
    setCheckMessage([verdict, gap].filter(Boolean).join('。'));
  });

  const handleSuggest = () => run('suggest', async () => {
    const result = await getSuggestions(id, { feeModel, cashBudget: Number(cashBudget) });
    setRecordId(result.recordId);
    setSuggestions(result.suggestions);
    setFunding(result.funding);
    setWarnings(result.warnings || []);
    setTargetStalePrices(result.stalePrices || []);
    setThresholdDetails(result.thresholdDetails || []);
  });

  // 只改建议的状态并重置再平衡间隔，不写流水；成交由用户在成员账户中录入或导入（TASK-120）
  const handleMark = () => {
    if (!window.confirm('标记为已调仓只更新这条建议的状态，不会记录任何交易。确认标记吗？')) return;
    run('mark', async () => {
      await markAdjusted(recordId);
      invalidateLedgerReadings(queryClient);
      switchSubTab('history');
    });
  };

  // 持仓的过期价格来自组合概览；本次建议另给出尚未持有的目标标的
  const heldStale = overview?.stalePrices || [];
  const stalePrices = [...heldStale, ...targetStalePrices.filter(item => !heldStale.some(held => held.symbol === item.symbol))];

  if (initialLoading) return <LoadingState />;
  if (loadError) return <ErrorState />;

  const chartCurrent = actualRatios.filter(item => item.ratio != null).map(item => ({ name: `${item.symbol} (${item.currency})`, value: item.ratio }));
  const chartPost = suggestions.map(item => ({ name: item.symbol, value: item.postRebalanceRatio }));

  return (
    <section className="space-y-5">
      <h2 className="text-xl font-semibold">再平衡建议</h2>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-gray-600">
          最近调仓：{overview ? lastRebalanceDateStr(overview.lastExecutedAt) ?? '暂无记录' : '—'}
        </span>
        <Button variant="primary" onClick={handleCheck} disabled={Boolean(action)}>
          {action === 'check' ? '检查中…' : '检查再平衡'}
        </Button>
        <Button variant="primary" onClick={handleSuggest} disabled={Boolean(action)}>
          {action === 'suggest' ? '生成中…' : '生成建议'}
        </Button>
        <Button
          variant="primary"
          onClick={handleMark}
          disabled={Boolean(action) || suggestions.length === 0 || !recordId}
        >
          {action === 'mark' ? '标记中…' : '标记为已调仓'}
        </Button>
      </div>
      {portfolio && !hasTargets && (
        <Banner
          tone="info"
          title="尚未设置目标配置"
          action={(
            <Button size="sm" variant="primary" onClick={() => navigate(ROUTES.PORTFOLIO_STRATEGY(id))}>
              去设置目标配置
            </Button>
          )}
        >
          当前可查看实际分布；设置目标后可比较实际与目标占比，并检查配置偏离。
        </Banner>
      )}
      <Card title="实际分布" subtitle="当前成员账户持仓按币种原币计算" bodyClassName={actualRatios.length === 0 ? 'text-sm text-gray-500' : undefined}>
        {actualRatios.length === 0 ? (
          '暂无成员账户或持仓，无法计算实际占比。'
        ) : (
          <DataTable
            label="实际分布"
            variant="plain"
            rows={actualRatios}
            rowKey={item => `${item.symbol}-${item.currency}`}
            columns={[
              { key: 'symbol', title: '资产' },
              { key: 'currency', title: '币种' },
              { key: 'ratio', title: '实际占比', align: 'right', render: item => percentText(item.ratio) },
            ]}
          />
        )}
      </Card>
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
      <StalePriceBanner items={stalePrices} />
      {checkMessage && <Banner tone="info">{checkMessage}</Banner>}
      {actionError && <Banner tone="danger">{actionError}</Banner>}
      {recordId && suggestions.length > 0 && (
        <PortfolioAccountGuide portfolioId={id} title="本页不会下单，也不记录交易">
          在券商完成调仓后，到成交所在的账户录入或导入流水，再把这条建议标记为已调仓。标记只更新建议状态并重新计算再平衡间隔。
        </PortfolioAccountGuide>
      )}
      {warnings.length > 0 && <Banner tone="warning">{warnings.map(rebalanceWarningText).join('；')}</Banner>}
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
            { key: 'currentRatio', title: '当前比例', align: 'right', render: d => percentText(d.currentRatio) },
            { key: 'absoluteDeviation', title: '绝对偏离', align: 'right', render: d => percentText(d.absoluteDeviation) },
            { key: 'relativeDeviation', title: '相对偏离', align: 'right', render: d => percentText(d.relativeDeviation) },
            { key: 'triggered', title: '触发项', render: d => d.triggeredThresholds?.join('、') || '-' },
          ]}
        />
      )}

      {actualRatios.some(item => item.ratio == null) && (
        <Banner tone="warning">有持仓缺少市值，所在币种的当前占比不给出（图中不显示）。</Banner>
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
            <PieChart accessibilityLayer={false}>
              <Pie data={chartCurrent} legendType="circle" dataKey="value" nameKey="name" innerRadius={35} outerRadius={55}>
                {chartCurrent.map(item => <Cell key={item.name} />)}
              </Pie>
              <Pie data={chartPost} legendType="circle" dataKey="value" nameKey="name" innerRadius={65} outerRadius={85}>
                {chartPost.map(item => <Cell key={item.name} />)}
              </Pie>
              {/* recharts 3 的 tooltip 条目默认沿用系列色，浅色底上不可读；显式固定为黑色（无对应主题 token） */}
              <Tooltip itemStyle={{ color: '#000' }} /><Legend itemSorter={null} />
            </PieChart>
          </ResponsiveContainer>
        </Card>
      </div>
    </section>
  );
}
