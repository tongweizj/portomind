// 旧组合流水新增 / 编辑 / 导入页（TASK-118 / TASK-119 停写）：保留路由给旧书签，只给出去券商账户操作的引导。
import { useParams } from 'react-router';
import PortfolioAccountGuide from '../../components/brokerageAccount/PortfolioAccountGuide';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { usePortfolio } from '../../hooks/usePortfolio';

export default function RetiredPortfolioTransaction() {
  const { id } = useParams();
  const { data: portfolio } = usePortfolio(id);
  useBreadcrumbLabel(portfolio?.name);
  return <PortfolioAccountGuide portfolioId={id} title="此页面已停用" />;
}
