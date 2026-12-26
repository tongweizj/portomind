// 券商账户详情：账户资料、资料待补提示、编辑与删除入口（TASK-117）；流水、持仓、现金（TASK-118）。
// 清空全部流水与删除账户（#190）都先预览确认范围；删除规则与范围复核由服务端判定。
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import AccountScopeDialog from '../../components/brokerageAccount/AccountScopeDialog';
import AccountOpening from '../../components/brokerageAccount/AccountOpening';
import AccountCash from '../../components/brokerageAccount/AccountCash';
import AccountPositions from '../../components/brokerageAccount/AccountPositions';
import ValuationBasisDialog from '../../components/brokerageAccount/ValuationBasisDialog';
import AccountTransactions from '../../components/brokerageAccount/AccountTransactions';
import { ErrorState, LoadingState } from '../../components/DataState';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { Banner, Button, Chip, Tabs } from '../../components/ui';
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
  const moreFields = [
    ['账户标识', maskedAccountNumber(account)],
    ['流水笔数', account.transactionCount],
  ];
  const marketValueText = valuationLoading ? '加载中…' : valuationError || !valuation ? '—' : accountAmountText(valuation);
  const asOfDate = valuation?.asOf ? new Date(valuation.asOf).toLocaleDateString('en-CA') : null;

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
      <div className="flex flex-wrap items-center justify-end gap-2">
        {pending && <Chip tone="warning">资料待补</Chip>}
        <Button size="sm" variant="primary" to={ROUTES.BROKERAGE_ACCOUNT_EDIT(id)}>编辑</Button>
        <Button size="sm" variant="danger" onClick={() => setDialog('clear')}>清空全部流水</Button>
        <Button size="sm" variant="danger" onClick={() => setDialog('delete')}>删除券商账户</Button>
      </div>
      <section aria-label="账户最新市值" className="rounded-[11px] border border-[var(--border)] bg-white px-6 py-5">
        <div className="grid gap-1" style={{ gridTemplateColumns: 'minmax(0, 1fr) auto' }}>
          <p className="text-[clamp(32px,4vw,49px)] font-bold leading-[1.12] tracking-[-0.045em] tabular-nums" aria-label="最新人民币总市值">
            {marketValueText}
          </p>
          <div className="flex flex-wrap items-start justify-end gap-2">
            {valuation?.incomplete && (
              <Link
                to={ROUTES.REMINDERS('assets')}
                className="rounded-[5px] px-2 py-1 text-xs font-semibold no-underline"
                style={{ backgroundColor: 'var(--warn-bg)', color: 'var(--warn-t)' }}
              >
                估值待核对 ›
              </Link>
            )}
            {valuation && (
              <>
                <Button size="sm" onClick={() => setBasisOpen(true)}>估值依据</Button>
                <Button size="sm" onClick={() => refetchValuation()} disabled={valuationFetching}>刷新估值</Button>
              </>
            )}
          </div>
          {asOfDate && <time dateTime={asOfDate} className="text-[13px] text-[var(--muted)]" style={{ gridColumn: '1 / -1' }}>{asOfDate}</time>}
        </div>
        <dl className="mt-4 grid gap-3 border-t pt-4 sm:grid-cols-3" style={{ borderColor: 'var(--border)' }}>
          {[['券商', brokerLabel(account)], ['归属组合', portfolioText(account)], ['账户类型', account.accountType || '—']].map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-[var(--muted)]">{label}</dt>
              <dd className="mt-1 text-[15px] font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="link" onClick={() => setShowMore(value => !value)} aria-expanded={showMore}>{showMore ? '收起更多资料' : '更多资料'}</Button>
          {showMore && moreFields.map(([label, value]) => (
            <span key={label} className="text-xs text-[var(--ink2)]">{label}：<strong>{value}</strong></span>
          ))}
        </div>
      </section>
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
