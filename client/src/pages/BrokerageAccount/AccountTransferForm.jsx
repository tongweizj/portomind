// 从券商账户发起证券划转（TASK-121）：/brokerage-accounts/:id/transfers/new。
// 当前账户固定为转出方，用户只选对方账户。份额核对、转出成本与承接成本都由服务端给出：先「核对划转」，再确认。
// requestId 在本页打开期间不变：确认请求超时后再点一次（或重新核对后再确认）不会入账两次。
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../../components/DataState';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { Banner, Button, Card, Field, Input, Select, Textarea } from '../../components/ui';
import { TRANSFER_COST_SOURCE_LABELS } from '../../constants/enums';
import { ROUTES } from '../../constants/routes';
import { useActiveAssets } from '../../hooks/useAssets';
import {
  invalidateLedgerReadings, useAccountPositions, useBrokerageAccount, useBrokerageAccounts, useConfirmTransfer, usePreviewTransfer,
} from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { maskedAccountNumber, portfolioText } from '../../utils/brokerageAccountDisplay';
import { formatMoney, formatQuantity } from '../../utils/ledgerDisplay';
import { createRandomId } from '../../utils/randomId';

const accountText = account =>
  `${account.alias}${account.accountKeyLast4 ? `（${maskedAccountNumber(account)}）` : ''}`;

const today = () => {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, '0')).join('-');
};

const emptyForm = () => ({
  counterpartAccountId: '', symbol: '', toSymbol: '', quantity: '', date: today(), notes: '', transferCost: '', fxRate: '',
});

// 换标的后，按原币种补充的成本不再适用
const SYMBOL_RESETS = {
  symbol: { toSymbol: '', transferCost: '', fxRate: '' },
  toSymbol: { transferCost: '', fxRate: '' },
};

/** 未填的可选项不提交；转入标的为空即与转出相同。 */
const toPayload = form => Object.fromEntries(Object.entries(form).filter(([, value]) => value !== ''));

function TransferSummary({ preview }) {
  const rows = [
    ['转出', `${accountText(preview.sourceAccount)} · ${preview.symbol} × ${formatQuantity(preview.quantity)}`],
    ['转入', `${accountText(preview.counterpartAccount)} · ${preview.toSymbol} × ${formatQuantity(preview.quantity)}`],
    ['转出账户份额', `${formatQuantity(preview.quantityBefore)} → ${formatQuantity(preview.quantityAfter)}（划转日）`],
    ['转出成本', `${formatMoney(preview.removedCost)} ${preview.removedCostCurrency}`],
    ['承接成本', preview.carryCost === null
      ? (preview.carryCostSource === 'unconverted' ? '未换算（转出账户成本未知）' : '待补充')
      : `${formatMoney(preview.carryCost)} ${preview.carryCostCurrency}（${TRANSFER_COST_SOURCE_LABELS[preview.carryCostSource]}）`],
  ];
  return (
    <section aria-label="划转核对结果" className="space-y-3">
      <dl className="grid gap-2 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="flex flex-wrap gap-x-3">
            <dt className="w-24 shrink-0 text-gray-500">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-gray-500">划转只移动份额与成本，不产生买卖盈亏，也不改变两边的现金。</p>
      {preview.warnings.map(item => <Banner key={item.code} tone="warning">{item.message}</Banner>)}
    </section>
  );
}

function TransferForm({ account }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [form, setForm] = useState(emptyForm);
  const [requestId] = useState(createRandomId);
  const preview = usePreviewTransfer(account.id);
  const confirm = useConfirmTransfer(account.id);
  const { data: accounts = [], isError: accountsFailed } = useBrokerageAccounts();
  const { data: holdings, isLoading: holdingsLoading, isError: holdingsFailed } = useAccountPositions(account.id);
  const { data: assets = [] } = useActiveAssets();

  // 重新核对时服务端认出本页的请求已经入账
  const recorded = preview.data?.alreadyRecorded;
  const checked = recorded ? undefined : preview.data;
  const counterparts = accounts.filter(item => item.id !== account.id);
  const positions = holdings?.positions || [];
  const held = positions.find(item => item.symbol === form.symbol);
  const needsCost = Boolean(checked?.requires.length || form.transferCost || form.fxRate);
  const busy = preview.isPending || confirm.isPending;
  const back = ROUTES.BROKERAGE_ACCOUNT_DETAIL(account.id);

  // 任何改动都使核对结果失效
  const [stale, setStale] = useState(false);
  const bind = key => ({
    value: form[key],
    disabled: busy,
    onChange: (event) => {
      const { value } = event.target;
      const resets = SYMBOL_RESETS[key];
      setForm(current => ({ ...current, [key]: value, ...resets }));
      setStale(true);
      confirm.reset();
      if (key in SYMBOL_RESETS) preview.reset();
    },
  });

  const check = async (event) => {
    event.preventDefault();
    confirm.reset();
    try {
      const result = await preview.mutateAsync({ ...toPayload(form), requestId });
      setStale(false);
      if (result.alreadyRecorded) invalidateLedgerReadings(queryClient);
    } catch {
      // 失败原因由下方 Banner 按 mutation 状态展示
    }
  };

  const submit = async () => {
    try {
      await confirm.mutateAsync({ ...toPayload(form), previewToken: checked.previewToken, requestId });
      navigate(back);
    } catch (error) {
      if (error.code === 'PREVIEW_STALE') setStale(true);
    }
  };

  const ready = checked && !stale && checked.requires.length === 0;
  return (
    <Card className="mx-auto max-w-xl">
      <form onSubmit={check} className="space-y-4">
        <Field label="转出账户（当前账户）">
          {id => <Input id={id} block readOnly value={accountText(account)} />}
        </Field>
        <Field label="对方账户" required error={accountsFailed ? '加载券商账户失败，请刷新重试' : undefined}
          hint={!accountsFailed && counterparts.length === 0 ? '还没有其他券商账户，请先新建' : undefined}>
          {id => (
            <Select id={id} block required {...bind('counterpartAccountId')}>
              <option value="">请选择转入的账户</option>
              {counterparts.map(item => <option key={item.id} value={item.id}>{accountText(item)} · {portfolioText(item)}</option>)}
            </Select>
          )}
        </Field>
        <Field label="划转标的" required
          error={holdingsFailed ? '加载持仓失败，请刷新重试' : undefined}
          hint={held ? `本账户当前持有 ${formatQuantity(held.quantity)}` : !holdingsLoading && !holdingsFailed && positions.length === 0 ? '当前账户没有可转出的持仓' : undefined}>
          {id => (
            <Select id={id} block required {...bind('symbol')}>
              <option value="">请选择本账户的持仓</option>
              {positions.map(item => <option key={item.symbol} value={item.symbol}>{item.symbol}（{item.currency}）</option>)}
            </Select>
          )}
        </Field>
        <Field label="转入标的" hint="对方账户持有同一证券另一币种的代码时才需要选择">
          {id => (
            <Select id={id} block {...bind('toSymbol')}>
              <option value="">与转出标的相同</option>
              {assets.filter(item => item.symbol !== form.symbol).map(item => (
                <option key={item._id} value={item.symbol}>{item.symbol} - {item.name}</option>
              ))}
            </Select>
          )}
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="划转份额" required>
            {id => <Input id={id} block type="number" min="0.00000001" step="any" required {...bind('quantity')} />}
          </Field>
          <Field label="划转日期" required>{id => <Input id={id} block type="date" required {...bind('date')} />}</Field>
        </div>
        {needsCost && (
          <div className="grid grid-cols-2 gap-4">
            <Field label={`转入成本${checked ? `（${checked.carryCostCurrency}）` : ''}`} hint="与换算依据填一项即可，同时填写时以此为准">
              {id => <Input id={id} block type="number" min="0.00000001" step="any" {...bind('transferCost')} />}
            </Field>
            <Field label={checked ? `换算依据（1 ${checked.removedCostCurrency} = ? ${checked.carryCostCurrency}）` : '换算依据'}>
              {id => <Input id={id} block type="number" min="0.00000001" step="any" {...bind('fxRate')} />}
            </Field>
          </div>
        )}
        <Field label="备注">{id => <Textarea id={id} maxLength={500} {...bind('notes')} />}</Field>

        {preview.isError && <Banner tone="danger">{getApiErrorMessage(preview.error, '核对划转失败')}</Banner>}
        {recorded && !stale && (
          <Banner tone="success" title="这笔划转已经入账">没有重复记账。可返回账户查看流水。</Banner>
        )}
        {checked && !stale && <TransferSummary preview={checked} />}
        {checked && !stale && checked.requires.length > 0 && (
          <Banner tone="warning">两边标的币种不同：请补充转入成本或换算依据其中一项，再重新核对。</Banner>
        )}
        {checked && stale && !busy && <p className="text-sm text-gray-500" role="status">内容已变化，请重新核对。</p>}
        {confirm.isError && (
          <Banner tone="danger">
            {getApiErrorMessage(confirm.error, '划转失败')}
            {' 可能已经入账：直接再次点击「确认划转」（或重新核对）即可，不会重复记账；不要离开本页重新发起。'}
          </Banner>
        )}
        <div className="flex gap-3">
          {ready && (
            <Button variant="primary" onClick={submit} disabled={busy}>{confirm.isPending ? '划转中…' : '确认划转'}</Button>
          )}
          <Button variant={ready ? 'default' : 'primary'} type="submit" disabled={busy}>
            {preview.isPending ? '核对中…' : preview.data ? '重新核对' : '核对划转'}
          </Button>
          <Button onClick={() => navigate(back)} disabled={confirm.isPending}>{recorded ? '返回账户' : '取消'}</Button>
        </div>
      </form>
    </Card>
  );
}

export default function AccountTransferForm() {
  const { id } = useParams();
  const { data: account, isLoading, isError, error } = useBrokerageAccount(id);
  useBreadcrumbLabel(account?.alias);

  if (isLoading) return <LoadingState />;
  if (isError) return <ErrorState>{getApiErrorMessage(error, '加载券商账户失败')}</ErrorState>;
  // key：切换账户时重置表单与 requestId，提交目标与页面显示的账户始终一致
  return <TransferForm key={id} account={account} />;
}
