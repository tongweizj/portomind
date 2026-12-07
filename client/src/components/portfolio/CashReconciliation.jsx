// src/components/portfolio/CashReconciliation.jsx
// TASK-103：来源账户现金核对。按来源账户 + 币种展示跨组合的已结算现金变动、结算日未知项、缺项与差额。
// 期初 / 期末余额由用户按券商对账单填写，随请求提交；是否「余额已核对」完全由服务端判定，
// 前端不做任何汇总或跨币种折算（规则 10），缺值显示「—」（规则 2）。
import { useMemo, useState } from 'react';
import { colors, radii } from '../../constants/design-tokens';
import { ASSET_CURRENCIES, TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { getApiErrorMessage } from '../../services/api.client';
import { useCashReconciliation } from '../../hooks/useTransactionImport';
import { DataTable } from '../DataTable';
import { Banner, Button, Card, Input, Select } from '../ui';

function money(value) {
  return value === null || value === undefined
    ? '—'
    : value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function toNumberOrNull(text) {
  const trimmed = String(text ?? '').trim();
  return trimmed === '' ? null : Number(trimmed);
}

// 明细列：已计入 / 结算日未知 / 缺现金金额三段共用
const ITEM_COLUMNS = [
  {
    key: 'cashDate', title: '现金日期', nowrap: true,
    render: item => (
      <>
        {item.cashDate ?? '—'}
        {item.cashDateBasis === 'activity' && <span style={{ color: colors.textMuted }}>（活动日）</span>}
      </>
    ),
  },
  { key: 'tradeDate', title: '成交 / 活动日', nowrap: true },
  { key: 'portfolio', title: '组合', render: item => item.portfolioName ?? item.portfolioId },
  { key: 'action', title: '类型', render: item => `${TRANSACTION_ACTION_LABELS[item.action] ?? item.action}${item.symbol ? ` · ${item.symbol}` : ''}` },
  { key: 'cashAmount', title: '金额', align: 'right', render: item => money(item.cashAmount) },
  {
    key: 'note', title: '备注',
    render: item => (
      <span style={{ color: colors.textMuted }}>
        {item.pair ? `换汇对端 ${item.pair.counterpart ? `${item.pair.counterpart.currency} ${money(item.pair.counterpart.cashAmount)}` : '缺失'}` : ''}
      </span>
    ),
  },
];

function CurrencyResult({ entry }) {
  const ok = entry.status === 'reconciled';
  return (
    <div className="space-y-2 p-3" style={{ border: `1px solid ${colors.border}`, borderRadius: radii.md }}>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <strong>{entry.currency}</strong>
        <span
          className="px-2 py-0.5 text-xs"
          style={{ borderRadius: radii.md, backgroundColor: ok ? colors.brandSurface : colors.bgPage, color: ok ? colors.brand : colors.warn }}
        >
          {entry.statusLabel}
        </span>
        <span>期初 {money(entry.openingBalance)}</span>
        <span>已知变动 {money(entry.knownChange)}</span>
        <span>计算期末 {money(entry.computedClosing)}</span>
        <span>券商期末 {money(entry.closingBalance)}</span>
        <span>差额 {money(entry.difference)}</span>
      </div>
      {entry.missing.length > 0 && (
        <ul className="list-disc pl-5 text-xs" style={{ color: colors.warn }}>
          {entry.missing.map(item => (
            <li key={item.code}>{item.reason}{item.count ? `（${item.count}）` : ''}{item.difference !== undefined ? `：${money(item.difference)}` : ''}</li>
          ))}
        </ul>
      )}
      {entry.portfolios.length > 0 && (
        <div className="text-xs" style={{ color: colors.textSecondary }}>
          {entry.portfolios.map(item => `${item.portfolioName ?? item.portfolioId}：${money(item.knownChange)}（${item.count} 笔）`).join('；')}
        </div>
      )}
      {(entry.items.length > 0 || entry.unknownSettlement.length > 0 || entry.incomplete.length > 0) && (
        <DataTable
          variant="plain"
          density="compact"
          label={`${entry.currency} 现金明细`}
          columns={ITEM_COLUMNS}
          rowKey="id"
          empty={null}
          sections={[
            { key: 'items', rows: entry.items },
            { key: 'unknown', label: '结算日未知（未计入变动）', rows: entry.unknownSettlement },
            { key: 'incomplete', label: '缺现金金额（未计入变动）', rows: entry.incomplete },
          ]}
        />
      )}
    </div>
  );
}

export default function CashReconciliation({ portfolioId, sourceAccounts }) {
  const candidates = useMemo(
    () => sourceAccounts.filter(account => account.portfolioIds?.includes(portfolioId)),
    [sourceAccounts, portfolioId]
  );
  const [accountId, setAccountId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [balances, setBalances] = useState({});
  const reconciliation = useCashReconciliation();
  const result = reconciliation.data || null;
  const error = reconciliation.isError ? getApiErrorMessage(reconciliation.error, '现金核对失败') : '';
  const loading = reconciliation.isPending;

  if (candidates.length === 0) return null;
  const selectedId = accountId || candidates[0].id;

  const setBalance = (currency, key, value) =>
    setBalances(previous => ({ ...previous, [currency]: { ...previous[currency], [key]: value } }));

  const submit = (event) => {
    event.preventDefault();
    const payload = {};
    for (const [currency, entry] of Object.entries(balances)) {
      const opening = toNumberOrNull(entry.opening);
      const closing = toNumberOrNull(entry.closing);
      if (opening !== null || closing !== null) payload[currency] = { opening, closing };
    }
    reconciliation.mutate({ id: selectedId, from, to, balances: payload });
  };

  return (
    <Card bodyClassName="space-y-3">
      <div>
        <h3 style={{ fontSize: 15, fontWeight: 600, color: colors.textPrimary, margin: 0 }}>来源账户现金核对</h3>
        <p style={{ fontSize: 12, color: colors.textMuted, margin: '4px 0 0' }}>
          汇总该来源账户在所有组合中的流水，按币种分别核对；成交按结算日（未知的单列），无结算日的现金类流水按活动日。
        </p>
      </div>
      <form onSubmit={submit} className="space-y-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <Select size="sm" value={selectedId} onChange={event => setAccountId(event.target.value)} aria-label="来源账户">
            {candidates.map(account => (
              <option key={account.id} value={account.id}>
                {account.alias}{account.accountKeyLast4 ? ` ·${account.accountKeyLast4}` : ''}
              </option>
            ))}
          </Select>
          <Input size="sm" type="date" value={from} onChange={event => setFrom(event.target.value)} aria-label="期间开始" required />
          <span>至</span>
          <Input size="sm" type="date" value={to} onChange={event => setTo(event.target.value)} aria-label="期间结束" required />
        </div>
        <div className="flex flex-wrap gap-3">
          {ASSET_CURRENCIES.map(({ value, label }) => (
            <div key={value} className="flex items-center gap-1">
              <span style={{ width: 64 }}>{label}</span>
              <Input
                size="sm" type="number" step="any" placeholder="期初余额" style={{ width: 110 }}
                value={balances[value]?.opening ?? ''} onChange={event => setBalance(value, 'opening', event.target.value)}
              />
              <Input
                size="sm" type="number" step="any" placeholder="券商期末余额" style={{ width: 120 }}
                value={balances[value]?.closing ?? ''} onChange={event => setBalance(value, 'closing', event.target.value)}
              />
            </div>
          ))}
        </div>
        <Button type="submit" size="sm" variant="primary" disabled={loading}>
          {loading ? '核对中…' : '核对'}
        </Button>
      </form>

      {error && <Banner tone="danger">{error}</Banner>}
      {result && (
        <div className="space-y-2">
          {result.cashDateRules?.length > 0 && (
            <ul className="list-disc pl-5 text-xs" style={{ color: colors.textSecondary }} aria-label="现金日期规则">
              {result.cashDateRules.map(rule => <li key={rule.code}>{rule.text}</li>)}
            </ul>
          )}
          {result.currencies.length === 0 ? (
            <div className="text-sm" style={{ color: colors.textMuted }}>该期间没有现金流水，也未填写余额。</div>
          ) : (
            result.currencies.map(entry => <CurrencyResult key={entry.currency} entry={entry} />)
          )}
        </div>
      )}
    </Card>
  );
}
