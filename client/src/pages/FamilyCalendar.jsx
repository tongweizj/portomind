// 家庭资产日历（#233 / #234，Spec #232）：选一个家庭日期，核对当日流水、逐户持仓与原币现金及人民币估值。
// 日期在地址栏 ?date= 中（刷新保留）；没有日期时默认打开最近一个已结束的家庭日（#241 决定，#242），由服务端按家庭时区解析，
// 读数返回后把真实日期写回地址栏（replace，不增加历史记录）。
// 页面上的读数与人民币估值（#234）只取自与所选日期一致的同一次响应。
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useSearchParams } from 'react-router';
import { ErrorState, LoadingState } from '../components/DataState';
import DayAccount from '../components/Household/DayAccount';
import DayValuationCard from '../components/Household/DayValuationCard';
import { Banner, Button, Card, Input } from '../components/ui';
import { ROUTES } from '../constants/routes';
import { useFamilyDay } from '../hooks/useFamily';
import { getApiErrorMessage } from '../services/api.client';
import { adjacentDates, readingText } from '../utils/familyCalendarDisplay';
import { LATEST_FINISHED } from '../hooks/useFamily';
import { groupTitle } from '../utils/householdDisplay';

export default function FamilyCalendar() {
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();
  const date = params.get('date') || '';
  const { data, isLoading, isError, error, refetch } = useFamilyDay(date || LATEST_FINISHED);
  const reading = data && (!date || data.date === date) ? data : null;
  useEffect(() => {
    if (date || !reading) return;
    // 写回真实日期后查询键换成该日期：先把已取到的读数放进去，免得重新加载闪一下
    queryClient.setQueryData(['family-day', reading.date], reading);
    setParams({ date: reading.date }, { replace: true });
  }, [date, reading, setParams, queryClient]);
  const adjacent = reading && adjacentDates(reading);
  const select = value => setParams(value ? { date: value } : {});
  const shown = date || reading?.date || '';
  const accounts = new Map(reading?.accounts.map(account => [account.accountId, account]));
  const values = new Map(reading?.valuation.accounts.map(value => [value.accountId, value]));

  return (
    <div className="space-y-6">
      <Card>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            日期
            <Input type="date" value={shown} onChange={event => select(event.target.value)} />
          </label>
          <Button disabled={!adjacent} onClick={() => select(adjacent.previous)}>前一日</Button>
          <Button disabled={!adjacent?.next} onClick={() => select(adjacent.next)}>后一日</Button>
          <Button to={ROUTES.FAMILY_OVERVIEW}>查看最新市值（家庭总览）</Button>
        </div>
        {reading && <p className="text-sm mt-2" data-testid="day-reading">{reading.date} · {readingText(reading)}</p>}
      </Card>

      {isError ? (
          <ErrorState>
            加载失败：{getApiErrorMessage(error, '查询失败')} <Button variant="link" onClick={() => refetch()}>重试</Button>
          </ErrorState>
        ) : isLoading || !reading ? <LoadingState /> : (
          <>
            <DayValuationCard reading={reading} />
            {reading.ledgerGaps.length > 0 && (
              <Banner tone="warning" title="账本待核对">
                {new Set(reading.ledgerGaps.map(gap => gap.accountId)).size} 个账户有待核对事项，展开账户查看。
              </Banner>
            )}
            {reading.accounts.every(account => !account.transactions.length) && (
              <Banner tone="info">所选日期全部账户无当日流水，下面是此前流水形成的持仓与现金。</Banner>
            )}
            {reading.portfolios.map(group => (
              <Card key={group.portfolioId || 'unassigned'} title={groupTitle(group)}>
                {group.accountIds.length
                  // 键含日期：换日期后账户回到收起状态
                  ? group.accountIds.map(id => (
                    <DayAccount
                      key={`${reading.date}:${id}`}
                      account={accounts.get(id)}
                      reading={reading}
                      value={values.get(id)}
                    />
                  ))
                  : <p className="text-sm">该组合没有券商账户。</p>}
              </Card>
            ))}
          </>
        )}
    </div>
  );
}
