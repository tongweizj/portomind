// 侧栏二级菜单的点击规则。保持无依赖，便于 node --test。

/**
 * 点击「家庭投资」这类可展开父项：收起时 → 展开并进入落点页；已展开时 → 只收起，当前页面保留。
 */
export function parentClick(expanded) {
  return expanded ? { expanded: false, navigate: false } : { expanded: true, navigate: true };
}
