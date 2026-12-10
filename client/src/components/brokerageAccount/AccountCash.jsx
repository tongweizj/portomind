// 券商账户详情「现金」（TASK-118）：各币种余额与缺项由服务端给出，不跨币种折算；下方为对账单核对。
import CashReconciliation from '../portfolio/CashReconciliation';
import { DataTable } from '../DataTable';
import { ErrorState, LoadingState } from '../DataState';
import { Card } from '../ui';
import { colors } from '../../constants/design-tokens';
import { useAccountCash } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { formatMoney } from '../../utils/ledgerDisplay';

const COLUMNS = [
  { key: 'currency', title: '币种' },
  { key: 'balance', title: '账面余额', align: 'right', render: row => formatMoney(row.balance) },
  { key: 'settledBalance', title: '已结算余额', align: 'right', render: row => formatMoney(row.settledBalance) },
  {
    key: 'missing', title: '缺项与说明',
    render: row => (
      <>
        {row.missing.map(item => (
          <div key={item.code} style={{ color: colors.warn }}>{item.reason}（{item.count} 笔）</div>
        ))}
        {row.derivedCount > 0 && <div style={{ color: colors.textMuted }}>{row.derivedCount} 笔的现金金额按成交推算</div>}
        {row.missing.length === 0 && row.derivedCount === 0 && '—'}
      </>
    ),
  },
];

export default function AccountCash({ account }) {
  const { data, isLoading, isError, error } = useAccountCash(account.id);
  if (isLoading) return <LoadingState />;
  if (isError) return <ErrorState>{getApiErrorMessage(error, '加载现金失败')}</ErrorState>;

  return (
    <div className="space-y-6">
      <Card title="现金" subtitle={`截至 ${data.asOf}`} bodyClassName="space-y-4">
        {data.currencies.length > 0
          ? <DataTable label="账户现金" rows={data.currencies} rowKey="currency" columns={COLUMNS} />
          : <p className="text-sm" style={{ color: colors.textMuted }}>该账户没有现金变动。</p>}
        <ul className="list-disc pl-5 text-xs" style={{ color: colors.textSecondary }} aria-label="现金口径">
          {data.rules.map(rule => <li key={rule}>{rule}</li>)}
        </ul>
      </Card>
      <CashReconciliation accounts={[account]} />
    </div>
  );
}
