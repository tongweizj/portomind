// src/components/portfolio/Rebalance.jsx
// 「再平衡」主 Tab：合并原「再平衡设置 / 再平衡建议 / 再平衡历史」三个子模块，
// 用内部子导航切换，避免丢失现有功能。
import { useState } from 'react';
import PortfolioRebalanceSettings from './PortfolioRebalanceSettings';
import RebalanceSuggester from './RebalanceSuggester';
import RebalanceHistory from './RebalanceHistory';
import { RebalanceTabContext } from './rebalanceTabContext';
import { colors, fontStack } from '../../constants/design-tokens';
import { Segmented } from '../ui';

const SUB_TABS = [
  { key: 'suggestions', label: '再平衡建议', component: RebalanceSuggester },
  { key: 'settings', label: '阈值设置', component: PortfolioRebalanceSettings },
  { key: 'history', label: '再平衡历史', component: RebalanceHistory },
];

export default function Rebalance() {
  const [activeKey, setActiveKey] = useState('suggestions');
  const Active = SUB_TABS.find(item => item.key === activeKey)?.component || RebalanceSuggester;

  return (
    <RebalanceTabContext.Provider value={{ switchSubTab: setActiveKey }}>
      <div style={{ fontFamily: fontStack.sans, color: colors.textPrimary }}>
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
