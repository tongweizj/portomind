// 所选日期的家庭人民币估值（#234）：总额、组合小计与缺项。金额与分组全部来自服务端同一次响应。
import { Link } from 'react-router';
import { ROUTES } from '../../constants/routes';
import { carriedQuotes, dayAmountText, gapImpactText, gapKey, gapKindText, gapLink, hasUnverifiedQuotes, splitGaps } from '../../utils/familyCalendarDisplay';
import { groupTitle } from '../../utils/householdDisplay';
import { useAuth } from '../auth/authContext';
import { Banner, Card, Chip } from '../ui';

export default function DayValuationCard({ reading }) {
  const { valuation } = reading;
  const { isAdmin } = useAuth();
  const carried = carriedQuotes(valuation);
  const { missing, notices } = splitGaps(valuation.gaps);
  const names = new Map(reading.accounts.map(account => [account.accountId, account.accountName]));
  const groups = new Map(reading.portfolios.map(group => [group.portfolioId, group]));
  const gapItem = (gap) => {
    const link = gapLink(gap, { isAdmin });
    return (
      <li key={gapKey(gap)} data-testid="day-gap">
        <Chip tone={gap.impact === 'none' ? 'neutral' : 'warning'}>{gapKindText(gap.code)}</Chip>{' '}
        <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(gap.accountId)} className="underline">{names.get(gap.accountId)}</Link>
        {' · '}{[gap.symbol, gap.currency].filter(Boolean).join(' · ')}{gap.symbol || gap.currency ? '：' : ''}{gap.message}（{gapImpactText(gap)}）{' '}
        <Link to={link.to} className="underline">{link.label}</Link>
      </li>
    );
  };
  return (
    <Card title="家庭人民币资产（持仓市值 + 现金）" subtitle={reading.finished ? '按日终适用的收盘价与参考汇率折算' : '当日尚未结束 · 盘中参考'}>
      <p className="text-3xl font-bold tabular-nums" data-testid="day-total">{dayAmountText(valuation)}</p>
      {hasUnverifiedQuotes(valuation.gaps) && (
        <p className="mt-1" data-testid="day-unverified-quotes"><Chip tone="warning">含未能确认的沿用报价，见下方提示</Chip></p>
      )}
      <ul className="text-sm mt-2">
        {valuation.portfolios.map(item => (
          <li key={item.portfolioId || 'unassigned'} data-testid={`day-group-${item.portfolioId || 'unassigned'}`}>
            {groupTitle(groups.get(item.portfolioId))}：{dayAmountText(item)}
          </li>
        ))}
      </ul>
      {carried.length > 0 && (
        <p className="text-sm mt-2" data-testid="day-carried">有效沿用（此后无新报价，照常计入）：{carried.join('、')}</p>
      )}
      {missing.length > 0 && (
        <Banner tone="warning" title="估值缺项与待核对事项">
          <ul className="list-disc pl-5">{missing.map(gapItem)}</ul>
        </Banner>
      )}
      {notices.length > 0 && (
        <div data-testid="day-notices">
          <Banner tone="info" title="待核实提示（金额照常计入）">
            <ul className="list-disc pl-5">{notices.map(gapItem)}</ul>
          </Banner>
        </div>
      )}
    </Card>
  );
}
