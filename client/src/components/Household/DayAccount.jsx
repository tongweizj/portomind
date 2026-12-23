// 家庭资产日历里的一个券商账户（#233）：可展开查看当日流水、日终持仓、原币现金与账本缺项。金额全部来自服务端。
import { useState } from 'react';
import { Link } from 'react-router';
import { DataTable } from '../DataTable';
import { Button, Chip } from '../ui';
import DayValuationBasis from './DayValuationBasis';
import { TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { colors } from '../../constants/design-tokens';
import { ROUTES } from '../../constants/routes';
import { amountText, clockText, dayAmountText, gapKey, hasUnverifiedQuotes, numberText } from '../../utils/familyCalendarDisplay';
import { isEditableTransaction } from '../../utils/ledgerDisplay';

const muted = { color: colors.textMuted, fontSize: 12 };

// 手工可改的流水直达原记录；其余动作没有单笔页面，进账户详情回查
const recordPath = (accountId, row) => (isEditableTransaction(row)
  ? ROUTES.BROKERAGE_ACCOUNT_TX_EDIT(accountId, row.id)
  : ROUTES.BROKERAGE_ACCOUNT_DETAIL(accountId));

function transactionColumns(accountId, timeZone) {
  return [
    { key: 'time', title: '时间', nowrap: true, render: row => (row.dateKind === 'datetime' ? clockText(row.date, timeZone) : '仅日期') },
    { key: 'action', title: '类型', nowrap: true, render: row => TRANSACTION_ACTION_LABELS[row.action] || row.action },
    { key: 'symbol', title: '标的', render: row => row.symbol || '—' },
    { key: 'quantity', title: '数量', align: 'right', render: row => (row.quantity == null ? '—' : numberText(row.quantity)) },
    { key: 'price', title: '单价', align: 'right', render: row => (row.price == null ? '—' : `${numberText(row.price)} ${row.currency}`) },
    {
      key: 'cashAmount', title: '现金金额', align: 'right', nowrap: true,
      render: row => (row.cashCurrency ? `${amountText(row.cashAmount)} ${row.cashCurrency}` : '—')
    },
    {
      key: 'record', title: '原记录',
      render: row => (
        <div>
          <Link to={recordPath(accountId, row)}>查看原记录</Link>
          {row.source?.fileName && <div style={muted}>{row.source.fileName}{row.source.rowNumber ? ` 第 ${row.source.rowNumber} 行` : ''}</div>}
          {row.notes && <div style={muted}>{row.notes}</div>}
        </div>
      )
    },
  ];
}

const reference = (value, format) => (value == null ? null : <div style={muted}>按已入账流水推算 {format(value)}</div>);

const POSITION_COLUMNS = [
  { key: 'symbol', title: '标的' },
  { key: 'quantity', title: '份额', align: 'right', render: row => <>{numberText(row.quantity)}{reference(row.ledgerQuantity, numberText)}</> },
  { key: 'remainingCost', title: '剩余成本', align: 'right', render: row => amountText(row.remainingCost) },
  { key: 'currency', title: '币种' },
];

const CASH_COLUMNS = [
  { key: 'currency', title: '币种' },
  { key: 'balance', title: '现金（交易日口径）', align: 'right', render: row => <>{amountText(row.balance)}{reference(row.ledgerBalance, amountText)}</> },
  {
    key: 'settledBalance', title: '已结算', align: 'right',
    render: row => (row.settledBalance == null && row.balance != null ? '结算待核对' : amountText(row.settledBalance))
  },
  { key: 'receivable', title: '未结算应收', align: 'right', render: row => amountText(row.receivable) },
  { key: 'payable', title: '未结算应付', align: 'right', render: row => amountText(row.payable) },
];

function Section({ title, children }) {
  return (
    <div>
      <h4 className="text-sm font-semibold mb-1">{title}</h4>
      {children}
    </div>
  );
}

export default function DayAccount({ account, reading, value }) {
  const [open, setOpen] = useState(false);
  const [basisOpen, setBasisOpen] = useState(false);
  const { timeZone } = reading;
  const unverified = account.status === 'unverified';
  const valuationGaps = reading.valuation.gaps.filter(gap => gap.accountId === account.accountId);
  return (
    <div data-testid={`day-account-${account.accountId}`} className="border-t first:border-t-0 py-2">
      <button type="button" className="flex w-full flex-wrap items-center gap-2 text-left" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
        <strong>{account.accountName}</strong>
        {unverified && <Chip tone="warning">账本待核对</Chip>}
        {hasUnverifiedQuotes(valuationGaps) && <Chip tone="neutral">含未确认报价</Chip>}
        <span style={muted}>
          {account.transactions.length ? `当日流水 ${account.transactions.length} 笔` : '当日无流水'}
        </span>
        <span className="ml-auto font-semibold tabular-nums" data-testid="day-value">{dayAmountText(value)}</span>
      </button>
      <Button variant="link" onClick={() => setBasisOpen(true)}>估值依据</Button>
      {basisOpen && (
        <DayValuationBasis
          accountName={account.accountName}
          reading={reading}
          valuation={value}
          gaps={valuationGaps}
          onClose={() => setBasisOpen(false)}
        />
      )}
      {open && (
        <div className="mt-2 space-y-4">
          {account.gaps.length > 0 && (
            <Section title="待核对事项">
              <ul className="text-sm list-disc pl-5">
                {account.gaps.map(gap => (
                  <li key={gapKey(gap)}>
                    {[gap.symbol, gap.currency].filter(Boolean).join(' · ')}{gap.symbol || gap.currency ? '：' : ''}{gap.message}
                  </li>
                ))}
              </ul>
              <Link className="text-sm" to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(account.accountId)}>到账户详情核对</Link>
            </Section>
          )}
          <Section title="当日流水">
            {account.transactions.length
              ? <DataTable variant="plain" density="compact" label="当日流水" rowKey="id" rows={account.transactions} columns={transactionColumns(account.accountId, timeZone)} />
              : <p style={muted}>当日无流水。</p>}
          </Section>
          <Section title="持仓">
            {account.positions.length
              ? <DataTable variant="plain" density="compact" label="持仓" rowKey={row => `${row.symbol}:${row.currency}`} rows={account.positions} columns={POSITION_COLUMNS} />
              : <p style={muted}>{unverified ? '没有可核对的持仓。' : '无持仓。'}</p>}
          </Section>
          <Section title="现金">
            {account.cash.length
              ? <DataTable variant="plain" density="compact" label="现金" rowKey="currency" rows={account.cash} columns={CASH_COLUMNS} />
              : <p style={muted}>{unverified ? '现金待核对。' : '账本没有现金记录。'}</p>}
          </Section>
        </div>
      )}
    </div>
  );
}
