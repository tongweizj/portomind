// 券商账户详情「持仓」（TASK-118）：数值全部来自服务端按账户重放；缺价显示「—」，账本不成立的标的单独列出。
import { DataTable } from '../DataTable';
import { ErrorState, LoadingState } from '../DataState';
import { Banner, Card } from '../ui';
import { colors } from '../../constants/design-tokens';
import { useAccountPositions } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { formatMoney, formatQuantity } from '../../utils/ledgerDisplay';
import { fmtPrice } from '../../utils/priceDisplay';
import { needsPriceWarning } from '../../utils/priceFreshness';
import PriceCell from '../PriceCell';
import StalePriceBanner from '../StalePriceBanner';

const POSITION_COLUMNS = [
  { key: 'symbol', title: '标的' },
  { key: 'currency', title: '币种' },
  { key: 'quantity', title: '份额', align: 'right', render: row => formatQuantity(row.quantity) },
  { key: 'avgCost', title: '平均成本', align: 'right', render: row => fmtPrice(row.avgCost, row.currency) },
  { key: 'remainingCost', title: '持仓成本', align: 'right', render: row => formatMoney(row.remainingCost) },
  { key: 'latestPrice', title: '最新价', align: 'right', render: row => <PriceCell position={row} text={fmtPrice(row.latestPrice, row.currency)} /> },
  { key: 'marketValue', title: '市值', align: 'right', render: row => formatMoney(row.marketValue) },
  { key: 'unrealizedPnl', title: '未实现盈亏', align: 'right', render: row => formatMoney(row.unrealizedPnl) },
  { key: 'realizedPnl', title: '已实现盈亏', align: 'right', render: row => formatMoney(row.realizedPnl) },
];

const TOTAL_COLUMNS = [
  { key: 'currency', title: '币种合计' },
  { key: 'remainingCost', title: '持仓成本', align: 'right', render: row => formatMoney(row.remainingCost) },
  { key: 'marketValue', title: '市值', align: 'right', render: row => formatMoney(row.marketValue) },
  { key: 'unrealizedPnl', title: '未实现盈亏', align: 'right', render: row => formatMoney(row.unrealizedPnl) },
  { key: 'realizedPnl', title: '已实现盈亏（含已清仓）', align: 'right', render: row => formatMoney(row.realizedPnl) },
];

export default function AccountPositions({ accountId }) {
  const { data, isLoading, isError, error } = useAccountPositions(accountId);
  if (isLoading) return <LoadingState />;
  if (isError) return <ErrorState>{getApiErrorMessage(error, '加载持仓失败')}</ErrorState>;

  return (
    <Card title="持仓" bodyClassName="space-y-4">
      {data.issues.length > 0 && (
        <Banner tone="warning" title="以下标的的流水无法推算出持仓，相关币种合计不给出">
          <ul className="list-disc pl-5">
            {data.issues.map(issue => <li key={issue.symbol}>{issue.symbol}：{issue.message}</li>)}
          </ul>
        </Banner>
      )}
      <StalePriceBanner items={data.positions.filter(needsPriceWarning)} />
      {data.positions.length > 0
        ? <DataTable label="账户持仓" rows={data.positions} rowKey="symbol" columns={POSITION_COLUMNS} />
        : <p className="text-sm" style={{ color: colors.textMuted }}>该账户当前没有持仓。</p>}
      {data.totals.length > 0 && <DataTable label="按币种合计" rows={data.totals} rowKey="currency" columns={TOTAL_COLUMNS} />}
    </Card>
  );
}
