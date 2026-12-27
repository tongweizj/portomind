import { useState } from 'react';
import { useNavigate } from 'react-router';
import { usePortfolios } from '../../hooks/usePortfolios';
import { PortfolioCard } from '../../components/PortfolioCard';
import { Button } from '../../components/ui';
import { ROUTES } from '../../constants/routes';

// 组合列表：查看、新建与归档筛选。家庭级汇总在「家庭总览」（TASK-122）。
export default function List() {
  const navigate = useNavigate();
  // CM-20：默认只显示未归档组合，开关打开后包含已归档组合
  const [showArchived, setShowArchived] = useState(false);
  const { data: portfolios, isLoading, isError } = usePortfolios({ includeArchived: showArchived });

  const portfolioList = portfolios || [];
  const archivedCount = portfolioList.filter(pf => pf.archived).length;

  return (
    <div className="space-y-6">
      <div className="flex justify-end items-center">
        <div className="flex items-center gap-4">
          <label className="flex items-center gap-2 text-sm text-gray-600 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={event => setShowArchived(event.target.checked)}
              className="rounded border-gray-300"
            />
            显示已归档{showArchived && archivedCount > 0 ? `（${archivedCount}）` : ''}
          </label>
          <Button variant="primary" onClick={() => navigate(ROUTES.PORTFOLIO_NEW)}>新建组合</Button>
        </div>
      </div>

      {isLoading ? (
        <p>加载组合中…</p>
      ) : isError ? (
        <p>加载组合失败，请重试</p>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {portfolioList.map(pf => (
              <PortfolioCard
                key={pf._id}
                portfolio={pf}
                onClick={() => navigate(ROUTES.PORTFOLIO_TAB(pf._id))}
              />
            ))}
          </div>

          {portfolioList.length === 0 && (
            <p className="text-gray-500">
              {showArchived ? '暂无组合' : '暂无进行中的组合；已归档组合可打开「显示已归档」查看'}
            </p>
          )}
        </>
      )}
    </div>
  );
}
