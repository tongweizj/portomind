import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchRoutes } from 'react-router';
import { PORTFOLIO_DEFAULT_TAB, ROUTE_PATTERNS, ROUTES } from '../src/constants/routes.js';

const routes = Object.values(ROUTE_PATTERNS).map((path) => ({ path }));
const match = (url) => matchRoutes(routes, url.split('?')[0])?.at(-1);

test('不指定 Tab 时组合详情直达默认 Tab，不经重定向', () => {
  assert.equal(ROUTES.PORTFOLIO_TAB('p1'), `/portfolios/view/p1/${PORTFOLIO_DEFAULT_TAB}`);
  assert.equal(ROUTES.PORTFOLIO_TAB('p1', 'rebalance'), '/portfolios/view/p1/rebalance');
});

test('带与不带 Tab 的详情地址都落在同一条路由', () => {
  assert.equal(match('/portfolios/view/p1').route.path, ROUTE_PATTERNS.PORTFOLIO_TAB);
  assert.equal(match('/portfolios/view/p1/transactions').route.path, ROUTE_PATTERNS.PORTFOLIO_TAB);
});

test('每个路径生成器的结果都能命中已声明的路由模板', () => {
  for (const [name, value] of Object.entries(ROUTES)) {
    const url = typeof value === 'function' ? value('x1', 'x2') : value;
    assert.ok(match(url), `${name} → ${url} 没有匹配的路由`);
  }
});
