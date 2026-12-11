// 旧组合流水入口的引导（TASK-118）：列出该组合的券商账户，写操作到账户中完成。
import { Banner, Button } from '../ui';
import { ROUTES } from '../../constants/routes';
import { useBrokerageAccounts } from '../../hooks/useBrokerageAccounts';

export default function PortfolioAccountGuide({ portfolioId, title = '流水在券商账户中维护' }) {
  const { data: accounts = [], isSuccess } = useBrokerageAccounts();
  const members = accounts.filter(account => account.portfolioId === portfolioId);

  return (
    <Banner title={title}>
      <p>新增、编辑、删除、导入流水请进入对应的券商账户。账户中新录入或导入的流水目前只计入账户，暂未计入本组合的持仓、收益与交易记录。</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {members.map(account => (
          <Button key={account.id} size="sm" to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(account.id)}>{account.alias}</Button>
        ))}
        {isSuccess && members.length === 0 && <span className="self-center">本组合还没有券商账户。</span>}
        <Button size="sm" variant="link" to={ROUTES.BROKERAGE_ACCOUNT_LIST}>全部券商账户</Button>
      </div>
    </Banner>
  );
}
