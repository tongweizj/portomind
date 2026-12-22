// 券商账户详情：账户资料、资料待补提示、编辑与删除入口（TASK-117）；流水、持仓、现金（TASK-118）。
// 清空全部流水与删除账户（#190）都先预览确认范围；删除规则与范围复核由服务端判定。
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import AccountScopeDialog from '../../components/brokerageAccount/AccountScopeDialog';
import AccountOpening from '../../components/brokerageAccount/AccountOpening';
import AccountCash from '../../components/brokerageAccount/AccountCash';
import AccountPositions from '../../components/brokerageAccount/AccountPositions';
import ValuationBasisDialog from '../../components/brokerageAccount/ValuationBasisDialog';
import AccountTransactions from '../../components/brokerageAccount/AccountTransactions';
import { ErrorState, LoadingState } from '../../components/DataState';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { Banner, Button, Card, Chip, Tabs } from '../../components/ui';
import { colors } from '../../constants/design-tokens';
import { ROUTES } from '../../constants/routes';
import { useAccountValuation, useBrokerageAccount } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { accountAmountText } from '../../utils/householdDisplay';
import {
  brokerLabel, isProfilePending, maskedAccountNumber, missingFieldsText, portfolioText,
} from '../../utils/brokerageAccountDisplay';

// #180：先看持仓，再按需切到现金与流水
const LEDGER_TABS = [
  { key: 'positions', label: '持仓' },
  { key: 'cash', label: '现金' },
  { key: 'opening', label: '期初' },
  { key: 'transactions', label: '流水' },
];

export default function BrokerageAccountDetail() {
  const { id } = useParams();
  const { data: account, isLoading, isError, error } = useBrokerageAccount(id);
  const navigate = useNavigate();
  const [dialog, setDialog] = useState(null);
  const [tab, setTab] = useState('positions');
  const [showMore, setShowMore] = useState(false);
  const { data: valuation, isLoading: valuationLoading, isError: valuationError, refetch: refetchValuation, isFetching: valuationFetching } = useAccountValuation(id);
  const [basisOpen, setBasisOpen] = useState(false);
  useBreadcrumbLabel(account?.alias);

  if (isLoading) return <LoadingState />;
  if (isError) return <ErrorState>{getApiErrorMessage(error, '加载券商账户失败')}</ErrorState>;

  const pending = isProfilePending(account);
  // 摘要：券商、类型、最新人民币总市值（旁带本次详情自己的计算时点）；其余资料收在「更多」里
  const summaryFields = [
    ['券商', brokerLabel(account)],
    ['账户类型', account.accountType || '—'],
  ];
  const moreFields = [
    ['账户标识', maskedAccountNumber(account)],
    ['归属组合', portfolioText(account)],
    ['流水笔数', account.transactionCount],
  ];
  const marketValueText = valuationLoading ? '加载中…' : valuationError || !valuation ? '—' : accountAmountText(valuation);

  return (
    <div className="space-y-6">
      {pending && (
        <Banner
          tone="warning"
          title={`资料待补：${missingFieldsText(account)}`}
          action={<Button size="sm" to={ROUTES.BROKERAGE_ACCOUNT_EDIT(id)}>补齐资料</Button>}
        >
          {account.missingFields.includes('alias') && `「${account.alias}」是临时名称。`}
          账户流水照常保留，补齐资料后才能导入流水。
        </Banner>
      )}
      <Card
        title={account.alias}
        subtitle={pending ? <Chip tone="warning">资料待补</Chip> : undefined}
        extra={(
          <div className="flex gap-2">
            <Button to={ROUTES.BROKERAGE_ACCOUNT_EDIT(id)}>编辑</Button>
            <Button variant="danger" onClick={() => setDialog('clear')}>清空全部流水</Button>
            <Button variant="danger" onClick={() => setDialog('delete')}>删除券商账户</Button>
          </div>
        )}
      >
        <dl className="grid gap-4 sm:grid-cols-3 text-sm">
          {summaryFields.map(([label, value]) => (
            <div key={label}>
              <dt style={{ color: colors.textSecondary }}>{label}</dt>
              <dd className="mt-1">{value}</dd>
            </div>
          ))}
          <div>
            <dt style={{ color: colors.textSecondary }}>最新市值（人民币）</dt>
            <dd className="mt-1 font-semibold" aria-label="最新人民币总市值">
              {marketValueText}
              {valuation && (
                <span className="ml-2 text-xs font-normal" style={{ color: colors.textMuted }}>
                  计算时点 {new Date(valuation.asOf).toLocaleString('zh-CN')}
                </span>
              )}
              {valuation && (
                <>
                  <Button size="sm" className="ml-2" onClick={() => setBasisOpen(true)}>估值依据</Button>
                  <Button size="sm" className="ml-1" onClick={() => refetchValuation()} disabled={valuationFetching}>刷新估值</Button>
                </>
              )}
            </dd>
          </div>
        </dl>
        <div className="mt-3">
          <Button size="sm" onClick={() => setShowMore(value => !value)} aria-expanded={showMore}>{showMore ? '收起' : '更多'}</Button>
        </div>
        {showMore && (
          <dl className="grid gap-4 sm:grid-cols-3 text-sm mt-3">
            {moreFields.map(([label, value]) => (
              <div key={label}>
                <dt style={{ color: colors.textSecondary }}>{label}</dt>
                <dd className="mt-1">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </Card>
      <Tabs label="账户账本" items={LEDGER_TABS} value={tab} onChange={setTab} />
      {tab === 'transactions' && <AccountTransactions key={id} account={account} />}
      {tab === 'positions' && <AccountPositions accountId={id} />}
      {tab === 'opening' && <AccountOpening key={id} account={account} />}
      {tab === 'cash' && <AccountCash key={id} account={account} />}
      {basisOpen && valuation && <ValuationBasisDialog valuation={valuation} onClose={() => setBasisOpen(false)} />}
      {dialog && (
        <AccountScopeDialog
          accountId={id}
          mode={dialog}
          onClose={() => setDialog(null)}
          onDone={() => {
            if (dialog === 'delete') navigate(ROUTES.BROKERAGE_ACCOUNT_LIST, { replace: true });
            else setDialog(null);
          }}
        />
      )}
    </div>
  );
}
