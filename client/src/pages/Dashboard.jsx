import PortfolioHealthTable from '../components/Dashboard/PortfolioHealthTable';
import { Button, Card } from '../components/ui';
import { usePortfolios } from '../hooks/usePortfolios';
import { ROUTES } from '../constants/routes';

export default function Dashboard() {
  const { data: portfolios = [], isLoading: portfoliosLoading, isError: portfoliosError } = usePortfolios();

  return (
    <div className="space-y-6">
      <Card
        title="待处理提醒"
        extra={<Button to={ROUTES.REMINDERS('pending')}>进入待处理提醒 →</Button>}
      >
        <p className="text-sm text-gray-600">提醒事件已集中到运维中心，可查看未读与全部事件、按组合筛选，并处理已读或忽略。</p>
      </Card>

      {/* TASK-066：组合健康表；#247 未读 Chip 带 portfolioId 进入待处理提醒 */}
      <PortfolioHealthTable
        portfolios={portfolios}
        isLoading={portfoliosLoading}
        isError={portfoliosError}
      />
    </div>
  );
}
