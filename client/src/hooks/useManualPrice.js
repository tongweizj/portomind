// #141 手工补录 / 更正：资产由服务端按价格代码定位（含旧裸代码资产）。
import { useMutation, useQuery } from '@tanstack/react-query';
import { getHistoryRefetch } from '../services/history-refetch.service';
import { saveManualPrice } from '../services/manualPrice.service';

/** asset：undefined 加载中；null 资产库中没有该代码。 */
export function useManualPrice(symbol) {
  const located = useQuery({
    queryKey: ['history-refetch', symbol],
    queryFn: () => getHistoryRefetch(symbol),
    retry: false,
  });
  const save = useMutation({ mutationFn: ({ assetId, ...body }) => saveManualPrice(assetId, body) });
  const asset = located.error?.status === 404 ? null : located.data;
  return { asset, loadError: asset === null ? null : located.error, save };
}
