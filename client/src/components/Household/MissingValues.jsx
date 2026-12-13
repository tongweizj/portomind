// 未计入家庭总资产的（账户, 币种）及原因（TASK-122）：缺价、缺汇率不按 0 显示，逐项列出。
import { Link } from 'react-router';
import { ROUTES } from '../../constants/routes';
import { Banner } from '../ui';

const SYMBOL_REASONS = { PRICE_MISSING: '缺少最新价', LEDGER_INVALID: '流水无法推算持仓' };

const reasonOf = item => (item.code === 'FX_RATE_MISSING'
  ? `缺少 ${item.currency} 对人民币汇率`
  : [
    ...item.symbols.map(({ symbol, reason }) => `${symbol} ${SYMBOL_REASONS[reason] || reason}`),
    ...(item.cashMissing ? ['现金余额无法计算（有流水缺少现金金额）'] : []),
  ].join('、'));

export default function MissingValues({ missing }) {
  if (missing.length === 0) return null;
  return (
    <Banner tone="warning" title="以下持仓与现金未计入家庭总资产">
      <ul className="list-disc pl-5">
        {missing.map(item => (
          <li key={`${item.accountId}-${item.currency}`}>
            <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(item.accountId)} className="underline">{item.accountName}</Link>
            {' · '}{item.currency}：{reasonOf(item)}
          </li>
        ))}
      </ul>
    </Banner>
  );
}
