// src/hooks/useInstrumentSelections.js
// #110 / #111（Spec #109）：导入页「本批」标的处理状态。只存于页面 state，换文件 / 换格式即 reset，新批次不沿用。
//   - symbolMap：本批手动选择（键为服务端 instrumentIssues[].key = symbolMapKey，值为已有标的存储代码）；
//   - appliedSymbolMap：最近一次成功预览所用的选择（与 symbolMap 不同即「已修改，请重新预览」）；
//   - selectedAssets：所选标的的展示信息；knownMatchGroups：出现过的待匹配组（匹配成功后仍展示，便于改选）；
//   - savedInstruments：已在添加页保存、尚未被预览重新判定的组，带收到通知时页面的输入修订号。
// 是否匹配始终以重新预览时服务端的判定为准；这里不持有业务规则。
import { useCallback, useState } from 'react';

export function useInstrumentSelections() {
  const [symbolMap, setSymbolMap] = useState({});
  const [appliedSymbolMap, setAppliedSymbolMap] = useState({});
  const [selectedAssets, setSelectedAssets] = useState({});
  const [knownMatchGroups, setKnownMatchGroups] = useState({});
  const [savedInstruments, setSavedInstruments] = useState({});

  /** 为一组报表标的选择已有标的；asset 为 null 表示清除选择。 */
  const select = (key, asset) => {
    setSymbolMap(current => {
      const next = { ...current };
      if (asset) next[key] = asset.symbol; else delete next[key];
      return next;
    });
    setSelectedAssets(current => ({ ...current, [key]: asset }));
  };

  /** 添加页保存通知：标记该组「已保存 · 待重新预览」。revision 为收到通知时的输入修订号。 */
  // 引用稳定：导入页的跨标签页订阅依赖它，不随渲染重建
  const markSaved = useCallback((message, revision) => {
    setSavedInstruments(current => ({ ...current, [message.key]: { ...message, revision } }));
  }, []);

  /**
   * 成功预览后调用。appliedMap 为该次请求实际带的 symbolMap；startRevision 为请求发起时的修订号：
   * 只清除发起前收到的保存标记（之后到达的不在本次结果内，保留）。
   */
  const applyPreview = (data, appliedMap, startRevision) => {
    setAppliedSymbolMap(appliedMap || {});
    setKnownMatchGroups(current => ({
      ...current,
      ...Object.fromEntries((data.instrumentIssues || []).filter(group => group.kind === 'match').map(group => [group.key, group])),
    }));
    setSavedInstruments(current => Object.fromEntries(
      Object.entries(current).filter(([, saved]) => saved.revision > startRevision)));
  };

  const reset = () => {
    setSymbolMap({});
    setAppliedSymbolMap({});
    setSelectedAssets({});
    setKnownMatchGroups({});
    setSavedInstruments({});
  };

  /** 此前出现过、已按本批选择匹配成功（不在当前 issues 中）的待匹配组。 */
  const matchedGroupsOf = (issues) => {
    const issueKeys = new Set(issues.map(group => group.key));
    return Object.values(knownMatchGroups).filter(group => !issueKeys.has(group.key) && appliedSymbolMap[group.key]);
  };

  return { symbolMap, appliedSymbolMap, selectedAssets, savedInstruments, select, markSaved, applyPreview, reset, matchedGroupsOf };
}
