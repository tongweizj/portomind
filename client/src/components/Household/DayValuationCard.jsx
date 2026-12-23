// 所选日期的家庭人民币估值（#234）：总额、组合小计与缺项。金额与分组全部来自服务端同一次响应。
import { Link } from 'react-router';
import { ROUTES } from '../../constants/routes';
import { dayAmountText } from '../../utils/familyCalendarDisplay';
import { groupTitle } from '../../utils/householdDisplay';
import { Banner, Card } from '../ui';

export default function DayValuationCard({ reading }) {
  const { valuation } = reading;
  const names = new Map(reading.accounts.map(account => [account.accountId, account.accountName]));
  const groups = new Map(reading.portfolios.map(group => [group.portfolioId, group]));
  return (
    <Card title="家庭人民币资产（持仓市值 + 现金）" subtitle={reading.finished ? '按日终适用的收盘价与参考汇率折算' : '当日尚未结束 · 盘中参考'}>
      <p className="text-3xl font-bold tabular-nums" data-testid="day-total">{dayAmountText(valuation)}</p>
      <ul className="text-sm mt-2">
        {valuation.portfolios.map(item => (
          <li key={item.portfolioId || 'unassigned'} data-testid={`day-group-${item.portfolioId || 'unassigned'}`}>
            {groupTitle(groups.get(item.portfolioId))}：{dayAmountText(item)}
          </li>
        ))}
      </ul>
      {valuation.gaps.length > 0 && (
        <Banner tone="warning" title="估值缺项与待核对事项">
          <ul className="list-disc pl-5">
            {valuation.gaps.map(gap => (
              <li key={`${gap.accountId}:${gap.code}:${gap.symbol || ''}:${gap.currency || ''}`}>
                <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(gap.accountId)} className="underline">{names.get(gap.accountId)}</Link>
                {' · '}{gap.message}
              </li>
            ))}
          </ul>
        </Banner>
      )}
    </Card>
  );
}
