// 组合侧需要写流水时的引导（TASK-118 / TASK-120）：组合只读，列出成员账户，写操作到账户中完成。
import { Banner, Button } from '../ui';
import { ROUTES } from '../../constants/routes';
import { usePortfolioMembers } from '../../hooks/usePortfolioMembers';

export default function PortfolioAccountGuide({
  portfolioId, title, children = '新增、编辑、删除、导入流水请进入对应的券商账户。'
}) {
  const { members, isSuccess } = usePortfolioMembers(portfolioId);

  return (
    <Banner title={title}>
      <p>{children}</p>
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
