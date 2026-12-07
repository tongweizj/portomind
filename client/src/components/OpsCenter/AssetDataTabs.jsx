// client/src/components/OpsCenter/AssetDataTabs.jsx
//
// TASK-075：资产数据 tab 的子视图编排：资产总表 / 采集记录。
// 子视图落 URL（`?tab=assets&view=records`），刷新保持；只挂载当前子视图，
// 采集记录的请求只在该子视图激活时发出。

import { useSearchParams } from 'react-router';
import { Segmented } from '../ui';
import { ASSET_VIEW_PARAM, ASSET_VIEW_RECORDS, ASSET_VIEWS, normalizeAssetView } from '../../constants/logTabs';
import AssetDataPanel from './AssetDataPanel';
import CollectionRecordsPanel from './CollectionRecordsPanel';

export default function AssetDataTabs() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeView = normalizeAssetView(searchParams.get(ASSET_VIEW_PARAM));

  const selectView = (key) => {
    if (key === activeView) return;
    const next = new URLSearchParams(searchParams);
    next.set(ASSET_VIEW_PARAM, key);
    setSearchParams(next);
  };

  return (
    <div className="space-y-3">
      <Segmented
        label="资产数据视图"
        value={activeView}
        onChange={selectView}
        items={ASSET_VIEWS.map((view) => ({ key: view.key, label: view.label, attrs: { 'data-testid': `ops-asset-view-${view.key}` } }))}
      />
      {activeView === ASSET_VIEW_RECORDS ? <CollectionRecordsPanel /> : <AssetDataPanel />}
    </div>
  );
}
