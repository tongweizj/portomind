// 顶栏面包屑的实体名通道：路径能确定层级，但组合名 / 标的名只有页面加载数据后才知道。
// 页面调用 useBreadcrumbLabel(name) 上报，AppLayout 把它填进 resolveBreadcrumb 的结果。
import { createContext, useContext, useEffect } from 'react';

export const BreadcrumbContext = createContext(() => {});

export function useBreadcrumbLabel(label) {
  const setLabel = useContext(BreadcrumbContext);
  useEffect(() => {
    setLabel(label || null);
    return () => setLabel(null);
  }, [label, setLabel]);
}
