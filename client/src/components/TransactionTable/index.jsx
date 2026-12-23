import { Link } from 'react-router';
import { ASSET_TYPES, TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { ROUTES } from '../../constants/routes';
import { portfolioText } from '../../utils/brokerageAccountDisplay';
import { fmtPrice } from '../../utils/priceDisplay';
import { formatMoney, isEditableTransaction, takesFundingReason } from '../../utils/ledgerDisplay';
import { formatShareChange, formatSplitRatio } from '../../utils/splitDisplay';
import { DataTable } from '../DataTable';
import { Button, Chip } from '../ui';
import './TransactionTable.css';

// TASK-044 R6：交易表格**唯一实现**，使用点：
//   ① 券商账户详情「流水」（onEdit/onDelete，唯一可写处，TASK-118）
//   ② 组合详情「交易记录」Tab（只读）
//   ③ 「全部交易」聚合页（showPortfolio=true，只读）
// 本组件只负责展示，不承载任何写校验——写路径始终经服务端（AC10）。
// 3.0：外观交给通用 DataTable；保留 table.transaction-table 类名与列顺序。

const ASSET_TYPE_LABELS = Object.fromEntries(ASSET_TYPES.map(o => [o.value, o.label]));

const DEFAULT_COLUMNS = ['date', 'symbol', 'action', 'assetType', 'quantity', 'price'];

// 中文表头（替换原先的 col.toUpperCase() 英文直出，Bug-3 根因之一）
const COLUMN_LABELS = {
  date: '日期',
  symbol: '资产代码',
  action: '类型',
  assetType: '证券类型',
  quantity: '份额',
  price: '价格',
  fee: '费用',
  cashAmount: '现金金额',
  portfolio: '组合',
  account: '券商账户',
  source: '来源',
  fundingReason: '资金原因',
  operations: '操作',
};

/**
 * @param {Object} props
 * @param {Array} props.transactions              交易数组
 * @param {string[]} [props.columns]              展示字段（默认 日期/代码/类型/证券类型/份额/价格）
 * @param {boolean} [props.showPortfolio]         显示「组合」列（聚合页 true，组合内 false）
 * @param {Array} [props.sourceAccounts]          columns 含 account / source 时按 sourceAccountId 查券商账户名称；组合列取该账户的当前归属
 * @param {(tx:Object)=>void} [props.onEdit]      提供则渲染「编辑」（账户内）
 * @param {(tx:Object)=>void} [props.onDelete]    提供则渲染「删除」（账户内）
 * @param {{ ids: Set<string>, onChange: (ids: Set<string>) => void }} [props.selection]
 *   提供则首列渲染勾选框（仅可补录资金原因的行，#175）
 * @param {string} [props.className]              额外 className
 * @param {import('react').ReactNode} [props.footer] 表格底栏（通常是 TablePager）
 */
export function TransactionTable({
  transactions = [],
  columns = DEFAULT_COLUMNS,
  showPortfolio = false,
  sourceAccounts = [],
  onEdit,
  onDelete,
  selection,
  className = '',
  footer,
}) {
  const hasActions = Boolean(onEdit || onDelete);

  const visibleColumns = [
    ...columns,
    ...(showPortfolio && !columns.includes('portfolio') ? ['portfolio'] : []),
    ...(hasActions && !columns.includes('operations') ? ['operations'] : []),
  ];

  const accountsById = new Map(sourceAccounts.map(a => [String(a.id), a]));
  const accountOf = tx => accountsById.get(String(tx.sourceAccountId));

  const renderCell = (tx, col) => {
    switch (col) {
      case 'date':
        // 交易日期可能是 Date 或 ISO 字符串，统一取日历日部分
        return tx.date ? String(tx.date).slice(0, 10) : '—';
      case 'action': {
        // Bug-1：四值映射，分红两类不再被误显为「卖出」
        const label = TRANSACTION_ACTION_LABELS[tx.action] || tx.action || '—';
        // TASK-121：划转标明对方账户，可进入另一端的账本
        const counterpartId = tx.transfer?.counterpartSourceAccountId;
        if (!counterpartId) return label;
        return (
          <>
            {label}{tx.transfer.direction === 'out' ? ' → ' : ' ← '}
            <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(counterpartId)} className="transaction-table__link">
              {accountsById.get(String(counterpartId))?.alias || '对方账户'}
            </Link>
          </>
        );
      }
      case 'assetType':
        // Bug-3：枚举中文，不再直出 stock/etf
        return ASSET_TYPE_LABELS[tx.assetType] || tx.assetType || '—';
      case 'quantity':
        // TASK-098：拆股显示带符号份额变动
        return tx.action === 'split' ? formatShareChange(tx.quantity) : (tx.quantity ?? '—');
      case 'price':
        // TASK-098：拆股无单价，显示拆股比例
        if (tx.action === 'split') return formatSplitRatio(tx.splitRatio);
        // Bug-2：按交易自身 currency 显示，不再硬编码 $
        return fmtPrice(tx.price, tx.currency);
      case 'fee':
        return formatMoney(tx.fee);
      case 'cashAmount':
        // 报表现金额；手工流水没有该字段，现金余额按成交推算，见账户「现金」
        return tx.cashAmount == null ? '—' : `${formatMoney(tx.cashAmount)} ${tx.cashCurrency || tx.currency || ''}`.trim();
      case 'account':
        if (!tx.sourceAccountId) return '未归入账户';
        return (
          <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(tx.sourceAccountId)} className="transaction-table__link">
            {accountOf(tx)?.alias || '查看账户'}
          </Link>
        );
      case 'portfolio': {
        // 归属看账户当前的组合；流水上的 portfolioId 只是历史字段（TASK-120）
        const account = accountOf(tx);
        if (!account) return '—';
        if (!account.portfolioId) return portfolioText(account);
        return (
          <Link to={ROUTES.PORTFOLIO_TAB(account.portfolioId, 'transactions')} className="transaction-table__link">
            {portfolioText(account)}
          </Link>
        );
      }
      case 'source': {
        // TASK-094：导入流水的来源追溯（来源账户 · 原行号 · 原成交编号）；手动录入显示「手动」
        if (!tx.source || tx.source.kind !== 'import') return '手动';
        const parts = [accountOf(tx)?.alias || '导入'];
        if (tx.source.rowNumber) parts.push(`${tx.source.rowNumberKind === 'original' ? '原行' : '文件行'} ${tx.source.rowNumber}`);
        if (tx.source.externalId) parts.push(`#${tx.source.externalId}`);
        return <span title={tx.source.fileName || ''}>{parts.join(' · ')}</span>;
      }
      case 'fundingReason':
        if (tx.fundingReason) return tx.fundingReason;
        return tx.fundingReasonStatus === 'unconfirmed' ? <Chip tone="warning">待补充</Chip> : '—';
      case 'operations':
        return (
          <span className="transaction-table__actions">
            {/* 决定 10：只有手动录入开放的动作可编辑；导入专有流水（现金类、换汇、划转、拆股）可删除后重新导入 */}
            {onEdit && isEditableTransaction(tx) && (
              <Button variant="link" onClick={() => onEdit(tx)}>编辑</Button>
            )}
            {onDelete && (
              <Button variant="danger-link" onClick={() => onDelete(tx)}>删除</Button>
            )}
          </span>
        );
      default:
        return tx[col] ?? '—';
    }
  };

  const RIGHT_ALIGNED = new Set(['quantity', 'price', 'fee', 'cashAmount']);
  const tableColumns = visibleColumns.map(col => ({
    key: col,
    title: COLUMN_LABELS[col] || col,
    align: RIGHT_ALIGNED.has(col) ? 'right' : undefined,
    nowrap: col === 'date' || col === 'operations',
    render: tx => renderCell(tx, col),
  }));
  if (selection) {
    const toggle = (id) => {
      const next = new Set(selection.ids);
      if (!next.delete(id)) next.add(id);
      selection.onChange(next);
    };
    const eligible = transactions.filter(takesFundingReason).map(tx => tx._id);
    const all = eligible.length > 0 && eligible.every(id => selection.ids.has(id));
    tableColumns.unshift({
      key: 'select',
      title: (
        <input type="checkbox" aria-label="全选本页可补录的流水" checked={all} disabled={!eligible.length}
          onChange={() => selection.onChange(new Set(all ? [] : eligible))} />
      ),
      render: tx => (takesFundingReason(tx) ? (
        <input type="checkbox" aria-label={`选择 ${String(tx.date).slice(0, 10)} 的流水`}
          checked={selection.ids.has(tx._id)} onChange={() => toggle(tx._id)} />
      ) : null),
    });
  }

  return (
    <DataTable
      label="交易记录"
      className={['transaction-table', className].filter(Boolean).join(' ')}
      columns={tableColumns}
      rows={transactions}
      rowKey={(tx, index) => tx._id || `row-${index}`}
      empty={null}
      footer={footer}
    />
  );
}
