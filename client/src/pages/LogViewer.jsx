// client/src/pages/LogViewer.jsx
//
// TASK-053（C-01）：/logs 从「单页原始日志」改为「子页面按查询参数编排的轻量子应用」。
// TASK-067：频道可见身份改为「运维中心」。
// v1.3：侧栏「运维中心」已列出全部子入口，页面内不再重复渲染一级 Tab 栏；
//   URL 仍用 `?tab=board|assets|server|task|alerts` 承载，刷新/书签/无效值回落 board 不变。
// NG6：本页与 /logs 子树**不出现任何写操作**（无 mutation、无 api.post/put/patch/delete）。
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import CronBoard from '../components/CronStatus/CronBoard';
import AssetDataTabs from '../components/OpsCenter/AssetDataTabs';
import Reminders from './Reminders';
import RawLogView from '../components/RawLog/RawLogView';
import {
  DEFAULT_LOG_TAB,
  LOG_TAB_ASSETS,
  LOG_TAB_ALERTS,
  LOG_TAB_PARAM,
  LOG_TABS,
  RAW_LOG_TAB_KEYS,
  normalizeLogTab
} from '../constants/logTabs';

const LogsPage = () => {
  const [searchParams] = useSearchParams();
  // URL 上的值不可信（手改 / 旧书签 / 空值）→ 一律经白名单归一化
  const activeTab = normalizeLogTab(searchParams.get(LOG_TAB_PARAM));

  // 筛选条件提升到本页（F-02 修复）：server/task 共用一组筛选 state，切换视图不重置。
  const [levelFilter, setLevelFilter] = useState('all');
  const [dateFilter, setDateFilter] = useState(() => new Date().toLocaleDateString('en-CA'));

  return (
    <div>
      {/* 侧栏是运维中心的唯一一级导航，本页只按 URL tab 挂载对应内容。 */}
      {activeTab === DEFAULT_LOG_TAB && (
        <section aria-label="任务运行看板">
          <CronBoard />
        </section>
      )}

      {activeTab === LOG_TAB_ALERTS && (
        <section aria-label="提醒">
          <Reminders />
        </section>
      )}

      {/* 资产数据：子视图资产总表 / 采集记录（TASK-075）。 */}
      {activeTab === LOG_TAB_ASSETS && (
        <section aria-label="资产数据">
          <AssetDataTabs />
        </section>
      )}

      {/*
        原始日志：仅在对应侧栏入口激活时挂载。
        `key={activeTab}` 让 server ↔ task 切换时组件重挂 → 页码回到第 1 页。
        筛选条件由本页持有，切换视图不重置（F-02 回归）。
      */}
      {RAW_LOG_TAB_KEYS.includes(activeTab) && (
        <section aria-label={LOG_TABS.find((tab) => tab.key === activeTab)?.label}>
          <RawLogView
            key={activeTab}
            logType={activeTab}
            levelFilter={levelFilter}
            dateFilter={dateFilter}
            onLevelFilterChange={setLevelFilter}
            onDateFilterChange={setDateFilter}
          />
        </section>
      )}
    </div>
  );
};

export default LogsPage;
