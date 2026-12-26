// 家庭资产提醒（#247）：只展示当前家庭汇总的估值缺项、过期行情与负现金，并链接到已有核对入口。
import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../DataState';
import { Card } from '../ui';
import { ROUTES } from '../../constants/routes';
import { useFamilySummary } from '../../hooks/useFamily';
import { formatCurrencyAmount } from '../../utils/priceDisplay';
import { missingReasonText } from '../../utils/householdDisplay';
import { stalePriceText } from '../../utils/priceFreshness';

function IssueLine({ children, links }) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b py-2 text-sm last:border-0" style={{ borderColor: 'var(--border)' }}>
      <span className="min-w-0 flex-1">{children}</span>
      <span className="flex shrink-0 gap-3">
        {links.map(link => (
          <Link key={link.to + link.label} to={link.to} className="underline" style={{ color: 'var(--brand)' }}>{link.label}</Link>
        ))}
      </span>
    </li>
  );
}

export default function HouseholdAlerts() {
  const { data: summary, isLoading, isError } = useFamilySummary();
  if (isLoading) return <LoadingState />;
  if (isError || !summary) return <ErrorState />;
  const { missing = [], stalePrices = [], negativeCash = [] } = summary;
  const total = missing.length + stalePrices.length + negativeCash.length;
  if (total === 0) return <EmptyState>当前家庭资产没有估值缺项、过期行情或负现金。</EmptyState>;

  return (
    <div className="space-y-4">
      <Card title={`估值缺项 · ${missing.length} 项`} subtitle="未计入家庭总资产，补齐价格、汇率或账本后重算">
        {missing.length === 0 ? <p className="text-sm text-gray-500">当前没有估值缺项。</p> : (
          <ul>
            {missing.map(item => (
              <IssueLine key={`${item.accountId}-${item.currency}`} links={[
                { to: ROUTES.BROKERAGE_ACCOUNT_DETAIL(item.accountId), label: '查看账户' },
                ...(item.symbols || []).map(row => ({ to: ROUTES.PRICE_HISTORY(row.symbol), label: `查看 ${row.symbol} 价格` })),
              ]}>
                <strong>{item.accountName}</strong> · {item.currency}：{missingReasonText(item).join('、') || '估值依据不完整'}
              </IssueLine>
            ))}
          </ul>
        )}
      </Card>
      <Card title={`过期行情 · ${stalePrices.length} 项`} subtitle="仍按旧报价计入总额，相关金额可能不准">
        {stalePrices.length === 0 ? <p className="text-sm text-gray-500">当前没有过期行情。</p> : (
          <ul>
            {stalePrices.map(item => (
              <IssueLine key={`${item.accountId ?? ''}-${item.symbol}`} links={[
                { to: ROUTES.PRICE_HISTORY(item.symbol), label: '查看价格历史' },
                ...(item.accountId ? [{ to: ROUTES.BROKERAGE_ACCOUNT_DETAIL(item.accountId), label: '查看账户' }] : []),
              ]}>
                {stalePriceText(item)}
              </IssueLine>
            ))}
          </ul>
        )}
      </Card>
      <Card title={`负现金 · ${negativeCash.length} 项`} subtitle="已照实从家庭总资产中扣除">
        {negativeCash.length === 0 ? <p className="text-sm text-gray-500">当前没有负现金。</p> : (
          <ul>
            {negativeCash.map(item => (
              <IssueLine key={`${item.accountId}-${item.currency}`} links={[
                { to: ROUTES.BROKERAGE_ACCOUNT_DETAIL(item.accountId), label: '查看账户并补记入金' },
              ]}>
                <strong>{item.accountName}</strong> · {item.currency}：{formatCurrencyAmount(item.amount, item.currency)}
              </IssueLine>
            ))}
          </ul>
        )}
      </Card>
      <p className="text-xs text-gray-500">
        这里只显示当前最新读数；某个历史估值日的缺项留在对应资产日历日核对。
      </p>
    </div>
  );
}
