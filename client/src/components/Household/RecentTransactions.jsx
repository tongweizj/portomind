// 最近交易预览（TASK-050 R10 / AC12）—— 纯展示组件，本页只做 5 条预览，全量在「全部交易」页。
// 组合名是账户当前归属；点账户名进入该券商账户（TASK-122）。
import { Link } from 'react-router';
import { EmptyState } from '../DataState';
import { ROUTES } from '../../constants/routes';
import { TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { colors } from '../../constants/design-tokens';
import { formatShareChange, formatSplitRatio } from '../../utils/splitDisplay';
import { Card } from '../ui';

// 接口 `GET /api/family/summary` 的 RECENT_LIMIT = 10（交易与再平衡同限），本页截到 5 条。
const PREVIEW_LIMIT = 5;

// 买/卖沿用既有配色语义（买入红、卖出绿）；标签文字走 enums 的唯一派生（AC16）。
const ACTION_BADGE_CLASSES = {
  buy: 'bg-red-50 text-red-700',
  sell: 'bg-emerald-50 text-emerald-700',
};
// 分红是收益事件、没有涨跌方向：取设计系统 tag 色（浅紫底 + 品牌紫字）。
const DIVIDEND_BADGE_STYLE = { backgroundColor: colors.brandSurface, color: colors.brand };
const isDividendAction = (action) => action === 'div_cash' || action === 'div_reinvest';

// 现金类流水（TASK-097）无数量单价：展示带符号现金金额与实际现金币种；拆股（TASK-098）展示份额变动与比例
function amountText(tx) {
  if (tx.action === 'split') return `${formatShareChange(tx.quantity)} 股（${formatSplitRatio(tx.splitRatio)}）`;
  if (tx.quantity != null) return tx.price == null ? `${tx.quantity} 股` : `${tx.quantity} × ${tx.price}`;
  if (tx.cashAmount != null) return `${tx.cashAmount} ${tx.cashCurrency || tx.currency || ''}`.trim();
  return '—';
}

export default function RecentTransactions({ transactions }) {
  const list = (transactions || []).slice(0, PREVIEW_LIMIT);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-gray-800">最近交易</h2>
        <Link to={ROUTES.PORTFOLIO_TX_ALL} className="text-sm text-blue-600 hover:underline">
          查看全部 →
        </Link>
      </div>

      {list.length === 0 ? (
        <EmptyState />
      ) : (
        <Card bodyClassName="space-y-2">
          {list.map(tx => (
            <div key={tx._id} className="flex items-center justify-between text-sm border-b last:border-0 pb-2 last:pb-0">
              <div>
                <span className="mr-2 font-medium text-gray-800">
                  {tx.sourceAccountId ? (
                    <>
                      <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(tx.sourceAccountId)} className="text-blue-600 hover:underline">
                        {tx.accountName || '查看账户'}
                      </Link>
                      <span className="ml-1 text-xs font-normal text-gray-400">{tx.portfolioName || '未分配'}</span>
                    </>
                  ) : '未归入账户'}
                </span>
                <span className="text-gray-600">{tx.symbol}</span>
                <span
                  className={`ml-2 text-xs px-1.5 py-0.5 rounded ${ACTION_BADGE_CLASSES[tx.action] || 'bg-gray-100 text-gray-500'}`}
                  style={isDividendAction(tx.action) ? DIVIDEND_BADGE_STYLE : undefined}>
                  {TRANSACTION_ACTION_LABELS[tx.action] || tx.action || '—'}
                </span>
              </div>
              <div className="text-right">
                <span className="text-gray-800">
                  {amountText(tx)}
                </span>
                <span className="ml-2 text-xs text-gray-400">{new Date(tx.date).toISOString().slice(0, 10)}</span>
              </div>
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}
