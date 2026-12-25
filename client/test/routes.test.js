import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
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

test('旧提醒规则入口保留，新提醒地址支持组合深链', () => {
  assert.equal(ROUTES.ALERT_RULES, '/alerts/rules');
  assert.equal(match(ROUTES.ALERT_RULES).route.path, ROUTE_PATTERNS.ALERT_RULES);
  assert.equal(
    ROUTES.REMINDERS('pending', { portfolioId: 'portfolio 1' }),
    '/logs?tab=alerts&view=pending&portfolioId=portfolio+1'
  );
  assert.equal(ROUTES.REMINDERS('rules'), '/logs?tab=alerts&view=rules');
});

test('每个路径生成器的结果都能命中已声明的路由模板', () => {
  for (const [name, value] of Object.entries(ROUTES)) {
    const url = typeof value === 'function' ? value('x1', 'x2') : value;
    assert.ok(match(url), `${name} → ${url} 没有匹配的路由`);
  }
});

// 页面跳转一律走 ROUTES。`services/` 里是后端 API 路径，不在此列。
test('源码里不手写页面路径', () => {
  const src = new URL('../src/', import.meta.url);
  const literal = /(?:\bto=\{?|\b(?:navigate|pick|startsWith)\(|pathname [!=]== |value === |\|\| )\s*['"`]\/(?![/\\])(?!['"`]\))/;
  const offenders = readdirSync(src, { recursive: true })
    .filter((file) => /\.jsx?$/.test(file) && !file.startsWith('services') && file !== 'constants/routes.js')
    .flatMap((file) => readFileSync(new URL(file, src), 'utf8').split('\n')
      .flatMap((line, index) => (literal.test(line) && !line.trim().startsWith('//') ? [`${file}:${index + 1}`] : [])));
  assert.deepEqual(offenders, []);
});
