// 券商账户内新增 / 编辑流水（TASK-118）：/brokerage-accounts/:id/transactions/{new,edit/:txId}。
// 账户取自路由并锁定显示；编辑只提交改动过的字段，带时刻的导入流水不会因为只显示到日期而被改写。
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../../components/DataState';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { Banner, Button, Card, Field, Input, Select, Textarea } from '../../components/ui';
import {
  ASSET_CURRENCIES, CASH_MOVEMENT_ACTIONS, MANUAL_TRANSACTION_ACTIONS, TRANSACTION_ACTION_LABELS,
} from '../../constants/enums';
import { ROUTES } from '../../constants/routes';
import { useActiveAssets } from '../../hooks/useAssets';
import {
  useAccountPositions, useAccountTransaction, useBrokerageAccount, useSaveAccountTransaction,
} from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { maskedAccountNumber } from '../../utils/brokerageAccountDisplay';
import { formatQuantity, isEditableTransaction } from '../../utils/ledgerDisplay';

const ACTION_OPTIONS = MANUAL_TRANSACTION_ACTIONS.map(value => ({ value, label: TRANSACTION_ACTION_LABELS[value] }));
const ACTION_HINTS = {
  cash_in: '入金：转入本账户的现金（含开始记账前的期初现金）。金额填正数，不涉及标的。',
  cash_out: '出金：从本账户转出的现金。金额填正数，系统按流出记账。',
  div_cash: '现金分红：分红金额 = 份额 × 每股分红，计入现金、不进持仓。',
  div_reinvest: '分红再投：按当日价格转增持仓（等价买入），份额填新增股数。',
};
const CN_MARKETS = ['CN-SH', 'CN-SZ'];
const isCashMovement = action => CASH_MOVEMENT_ACTIONS.includes(action);
// 成交与入金 / 出金各自提交的字段
const TRADE_KEYS = ['symbol', 'action', 'quantity', 'price', 'fee', 'date', 'notes'];
const CASH_KEYS = ['action', 'currency', 'amount', 'date', 'notes'];

const initialForm = transaction => ({
  symbol: transaction?.symbol || '',
  action: transaction?.action || 'buy',
  quantity: String(transaction?.quantity ?? ''),
  price: String(transaction?.price ?? ''),
  fee: String(transaction?.fee ?? 0),
  currency: transaction?.currency || '',
  amount: transaction?.cashAmount == null ? '' : String(Math.abs(transaction.cashAmount)),
  date: String(transaction?.date || new Date().toISOString()).slice(0, 10),
  notes: transaction?.notes || '',
});

function TransactionForm({ account, transaction }) {
  const navigate = useNavigate();
  const save = useSaveAccountTransaction(account.id, transaction?._id);
  const { data: assets = [], isError: assetsFailed } = useActiveAssets();
  const { data: holdings } = useAccountPositions(account.id);
  const [initial] = useState(() => initialForm(transaction));
  const [form, setForm] = useState(initial);

  const bind = key => ({
    value: form[key],
    onChange: event => setForm(current => ({ ...current, [key]: event.target.value })),
  });
  // 编辑停用标的的流水时，下拉中仍保留原标的
  const asset = assets.find(item => item.symbol === form.symbol)
    || (transaction?.symbol === form.symbol ? { ...transaction, type: transaction.assetType } : null);
  const listed = assets.some(item => item.symbol === initial.symbol);
  // 账本推算不出持仓的标的、以及持仓尚未读到时为 null（显示「—」），确实没持有才是 0
  const broken = holdings?.issues.some(item => item.symbol === form.symbol);
  const held = !holdings || broken ? null : holdings.positions.find(item => item.symbol === form.symbol)?.quantity ?? 0;
  const cash = isCashMovement(form.action);
  // 编辑时不能在成交与入金 / 出金之间改类型（服务端同样拒绝）
  const actionOptions = transaction
    ? ACTION_OPTIONS.filter(option => isCashMovement(option.value) === isCashMovement(transaction.action))
    : ACTION_OPTIONS;
  const isCnBuy = form.action === 'buy' && CN_MARKETS.includes(asset?.market);
  const back = ROUTES.BROKERAGE_ACCOUNT_DETAIL(account.id);

  const submit = async (event) => {
    event.preventDefault();
    // TR-08：A 股整手提示，不阻断
    if (isCnBuy && Number(form.quantity) % 100 !== 0 &&
        !window.confirm(`A股买入通常以 100 股（一手）的整数倍进行，当前数量 ${form.quantity} 不是整手。是否仍要提交？`)) {
      return;
    }
    const payload = Object.fromEntries((cash ? CASH_KEYS : TRADE_KEYS)
      .filter(key => !transaction || form[key] !== initial[key])
      .map(key => [key, form[key]]));
    try {
      if (Object.keys(payload).length) await save.mutateAsync(payload);
      navigate(back);
    } catch {
      // 失败原因由下方 Banner 按 mutation 状态展示
    }
  };

  return (
    <Card className="mx-auto max-w-xl">
      <form onSubmit={submit} className="space-y-4">
        <Field label="券商账户">
          {id => <Input id={id} block readOnly value={account.accountKeyLast4 ? `${account.alias}（${maskedAccountNumber(account)}）` : account.alias} />}
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="交易类型">{id => <Select id={id} block options={actionOptions} {...bind('action')} />}</Field>
          <Field label="交易日期" required>{id => <Input id={id} block type="date" required {...bind('date')} />}</Field>
        </div>
        {cash ? (
          <div className="grid grid-cols-2 gap-4">
            <Field label="币种" required>
              {id => (
                <Select id={id} block required {...bind('currency')}>
                  <option value="">请选择币种</option>
                  {ASSET_CURRENCIES.map(item => <option key={item.value} value={item.value}>{item.label}（{item.value}）</option>)}
                </Select>
              )}
            </Field>
            <Field label="金额" required>
              {id => <Input id={id} block type="number" min="0.01" step="any" required {...bind('amount')} />}
            </Field>
          </div>
        ) : (
          <>
            <Field
              label="资产代码"
              required
              error={assetsFailed ? '加载标的失败，请刷新重试' : undefined}
              hint={asset ? `市场：${asset.market} ｜ 币种：${asset.currency}` : undefined}
            >
              {id => (
                <Select id={id} block required {...bind('symbol')}>
                  <option value="">请选择资产</option>
                  {initial.symbol && !listed && <option value={initial.symbol}>{initial.symbol}</option>}
                  {assets.map(item => <option key={item._id} value={item.symbol}>{item.symbol} - {item.name}</option>)}
                </Select>
              )}
            </Field>
            <div className="grid grid-cols-3 gap-4">
              <Field
                label="交易份额"
                required
                hint={form.action === 'sell' && form.symbol && holdings ? `本账户当前持有 ${formatQuantity(held)}` : undefined}
              >
                {id => <Input id={id} block type="number" min="0.00000001" step="any" required {...bind('quantity')} />}
              </Field>
              <Field label={form.action === 'div_cash' ? '每股分红' : '交易价格'} required>
                {id => <Input id={id} block type="number" min="0.00000001" step="any" required {...bind('price')} />}
              </Field>
              <Field label="费用">
                {id => <Input id={id} block type="number" min="0" step="any" {...bind('fee')} />}
              </Field>
            </div>
          </>
        )}
        {ACTION_HINTS[form.action] && <p className="text-xs text-gray-500">{ACTION_HINTS[form.action]}</p>}
        {isCnBuy && <p className="text-xs text-gray-500">A股买入建议以 100 股（一手）整数倍进行。</p>}
        <Field label="备注">{id => <Textarea id={id} {...bind('notes')} />}</Field>

        {save.isError && <Banner tone="danger">{getApiErrorMessage(save.error, '保存流水失败')}</Banner>}
        <div className="flex gap-3">
          <Button variant="primary" type="submit" disabled={save.isPending}>
            {save.isPending ? '保存中…' : transaction ? '保存' : '提交流水'}
          </Button>
          <Button onClick={() => navigate(back)} disabled={save.isPending}>取消</Button>
        </div>
      </form>
    </Card>
  );
}

export default function AccountTransactionForm() {
  const { id, txId } = useParams();
  const account = useBrokerageAccount(id);
  const transaction = useAccountTransaction(id, txId);
  useBreadcrumbLabel(account.data?.alias);

  if (account.isLoading || (txId && transaction.isLoading)) return <LoadingState />;
  if (account.isError) return <ErrorState>{getApiErrorMessage(account.error, '加载券商账户失败')}</ErrorState>;
  if (txId && transaction.isError) return <ErrorState>{getApiErrorMessage(transaction.error, '加载流水失败')}</ErrorState>;
  if (txId && !isEditableTransaction(transaction.data)) {
    return (
      <Banner tone="warning" title="这笔流水不能编辑" action={<Button size="sm" to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(id)}>返回账户</Button>}>
        该类流水由导入或划转写入；可在账户中删除后重新录入。
      </Banner>
    );
  }
  // key：切换账户或流水时重置表单，提交目标与页面显示的账户始终一致
  return <TransactionForm key={`${id}/${txId || 'new'}`} account={account.data} transaction={txId ? transaction.data : undefined} />;
}
