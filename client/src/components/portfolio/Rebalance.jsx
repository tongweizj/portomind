// src/components/portfolio/Rebalance.jsx
// 「操作建议」主 Tab（路由 key 仍为 rebalance）：提供「策略设置」独立页入口，
// 并保留既有再平衡建议 / 历史子视图（#262 将替换为检查记录）。
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import RebalanceSuggester from './RebalanceSuggester';
import RebalanceHistory from './RebalanceHistory';
import { RebalanceTabContext } from './rebalanceTabContext';
import { colors, fontStack } from '../../constants/design-tokens';
import { Button, Segmented } from '../ui';
import { ROUTES } from '../../constants/routes';

const SUB_TABS = [
  { key: 'suggestions', label: '再平衡建议', component: RebalanceSuggester },
  { key: 'history', label: '再平衡历史', component: RebalanceHistory },
];

export default function Rebalance() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [activeKey, setActiveKey] = useState('suggestions');
  const Active = SUB_TABS.find(item => item.key === activeKey)?.component || RebalanceSuggester;

  return (
    <RebalanceTabContext.Provider value={{ switchSubTab: setActiveKey }}>
      <div style={{ fontFamily: fontStack.sans, color: colors.textPrimary }}>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold">操作建议</h2>
            <p className="text-sm text-gray-500">策略与偏差检查入口；配置与触发条件在「策略设置」统一维护。</p>
          </div>
          <Button onClick={() => navigate(ROUTES.PORTFOLIO_STRATEGY(id))}>策略设置</Button>
        </div>
        {/* 子导航 */}
        <Segmented
          label="再平衡子视图"
          className="mb-5"
          value={activeKey}
          onChange={setActiveKey}
          items={SUB_TABS.map(item => ({ key: item.key, label: item.label }))}
        />

        <Active />
      </div>
    </RebalanceTabContext.Provider>
  );
}
