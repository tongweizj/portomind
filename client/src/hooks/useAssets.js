// src/hooks/useAssets.js
// 标的（资产库）相关的 TanStack Query hooks：页面经 hook 调用 services/asset.service.js。
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { getAssets } from '../services/asset.service';

/**
 * 在已有标的中搜索（#110：导入预览中选择候选之外的标的）。复用 GET /api/assets?search=&active=true，
 * 只返回启用资产；关键字为空时不请求。
 */
export function useAssetSearch(search) {
  const keyword = (search || '').trim();
  return useQuery({
    queryKey: ['assets', 'search', keyword],
    queryFn: async () => (await getAssets({ search: keyword, active: true, pageSize: 20 })).data,
    enabled: keyword.length > 0,
    staleTime: 1000 * 30,
    placeholderData: keepPreviousData,
  });
}

/** 启用中的标的（账户流水表单的下拉选项） */
export function useActiveAssets() {
  return useQuery({
    queryKey: ['assets', 'active'],
    queryFn: async () => (await getAssets({ pageSize: 100, active: true })).data,
  });
}
