// 家庭总览（TASK-122 / Spec #115 R4）：「家庭投资」默认页，家庭级汇总的唯一展示处。
// 覆盖全部券商账户、每户一次（含未分配账户与归档组合的成员）；汇率面板自取数据，汇总失败不影响它。
import { ErrorState, LoadingState } from '../components/DataState';
import { Button } from '../components/ui';
import { ROUTES } from '../constants/routes';
import AccountSummary from '../components/Household/AccountSummary';
import ContributionBar from '../components/Household/ContributionBar';
import CurrencyBuckets from '../components/Household/CurrencyBuckets';
import FxPanel from '../components/Household/FxPanel';
import MissingValues from '../components/Household/MissingValues';
import NegativeCash from '../components/Household/NegativeCash';
import RecentRebalance from '../components/Household/RecentRebalance';
import RecentTransactions from '../components/Household/RecentTransactions';
import StalePriceBanner from '../components/StalePriceBanner';
import TotalAssetsCard from '../components/Household/TotalAssetsCard';
import { useFamilySummary } from '../hooks/useFamily';

export default function FamilyOverview() {
  const { data: summary, isLoading, isError } = useFamilySummary();

  return (
    <div className="space-y-6">
      <div className="flex justify-end">
        <Button to={ROUTES.FAMILY_CALENDAR()}>资产日历（按日查账）</Button>
      </div>
      {isLoading ? <LoadingState /> : isError || !summary ? <ErrorState /> : (
        <>
          <TotalAssetsCard summary={summary} />
          <AccountSummary contributions={summary.portfolioContributions} />
          <ContributionBar contributions={summary.portfolioContributions} />
          <MissingValues missing={summary.missing} />
          <StalePriceBanner items={summary.stalePrices} />
          <NegativeCash items={summary.negativeCash} />
          <CurrencyBuckets buckets={summary.buckets} missing={summary.missing} />
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <RecentTransactions transactions={summary.recentTransactions} />
            <RecentRebalance records={summary.recentRebalanceRecords} />
          </div>
        </>
      )}
      <FxPanel />
    </div>
  );
}
