// client/scripts/fixtures/task161-fixture.jsx
//
// TASK-161 验收夹具（不属于产品代码，只由 client/scripts/verify-task-161.cjs 使用）。
// 渲染带图例 / tooltip 的两个真实图表组件（adapter 注入数据），固化图表库升级前的读数：
// 图例与 tooltip 的排列顺序、饼图图例图标与 tooltip 颜色、图表不进入键盘焦点序列。
// 期望值是 Recharts 2.15 下的实测结果，写成字面量。

import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { api } from '../../src/services/api.client';
import PositionHistory from '../../src/components/portfolio/PositionHistory';
import RebalanceSuggester from '../../src/components/portfolio/RebalanceSuggester';
import { RebalanceTabContext } from '../../src/components/portfolio/rebalanceTabContext';

const history = ['2026-01-01', '2026-01-02'].flatMap(date => ['USD', 'CAD'].map(currency => ({
  date, currency, quantity: 1, remainingCost: 80, costBaseline: 80, marketValue: 100, unrealizedPnl: 20,
})));
const suggestion = (symbol, postRebalanceRatio) => ({
  symbol, postRebalanceRatio, action: 'buy', quantity: 1, grossValue: 1, estimatedFee: 0, estimatedTax: 0,
});
const RESPONSES = {
  '/portfolios/p1/positions/history': history,
  '/portfolios/p1/stats/actual-ratios': [
    { symbol: 'BBB', currency: 'CAD', ratio: 60 },
    { symbol: 'AAA', currency: 'CAD', ratio: 40 },
  ],
  '/portfolios/p1/rebalance/history': [
    { _id: 'r1', status: 'PENDING', suggestions: [suggestion('DDD', 70), suggestion('CCC', 30)] },
  ],
};
api.defaults.adapter = async config => ({
  data: { success: true, data: RESPONSES[config.url] ?? [], pagination: { total: 0 } },
  status: 200, statusText: 'OK', headers: {}, config,
});

createRoot(document.getElementById('root')).render(
  <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={['/p/p1']}>
      <Routes>
        <Route path="/p/:id" element={(
          <RebalanceTabContext.Provider value={{ switchSubTab() {} }}>
            <div id="history" style={{ width: 900 }}><PositionHistory /></div>
            <div id="rebalance" style={{ width: 900 }}><RebalanceSuggester /></div>
          </RebalanceTabContext.Provider>
        )} />
      </Routes>
    </MemoryRouter>
  </QueryClientProvider>
);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const texts = (root, selector) => [...root.querySelectorAll(selector)].map(node => node.textContent);
const results = [];
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok, detail: ok ? '' : JSON.stringify(actual) });
}

async function run() {
  await sleep(3000);
  const historyRoot = document.getElementById('history');
  const rebalanceRoot = document.getElementById('rebalance');
  const series = ['市值 (USD)', '市值 (CAD)', '剩余成本 (USD)', '剩余成本 (CAD)'];
  check('持仓历史图例按声明顺序', texts(historyRoot, '.recharts-legend-item-text'), series);
  check('再平衡图例先内环后外环、按数据顺序', texts(rebalanceRoot, '.recharts-legend-item-text'),
    ['BBB (CAD)', 'AAA (CAD)', 'DDD', 'CCC']);

  const plot = historyRoot.querySelector('.recharts-wrapper');
  plot.scrollIntoView();
  // 事件处理经 requestAnimationFrame 节流，虚拟时间下单次事件可能落空：移动指针直到 tooltip 出现
  for (let i = 0; i < 20 && !historyRoot.querySelector('.recharts-tooltip-item-name'); i++) {
    const box = plot.getBoundingClientRect();
    plot.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: box.x + box.width - 40 - (i % 2), clientY: box.y + box.height / 3 }));
    await sleep(200);
  }
  check('持仓历史 tooltip 按声明顺序',
    texts(historyRoot, '.recharts-tooltip-item-name'), series);

  check('再平衡图例图标是圆点',
    [...rebalanceRoot.querySelectorAll('.recharts-legend-item path')].map(path => path.getAttribute('d').includes('A')),
    [true, true, true, true]);
  const sector = rebalanceRoot.querySelector('.recharts-sector');
  for (let i = 0; i < 20 && !rebalanceRoot.querySelector('.recharts-tooltip-item'); i++) {
    for (const type of ['mouseover', 'mousemove']) sector.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    await sleep(200);
  }
  check('再平衡 tooltip 文字为黑色',
    [...rebalanceRoot.querySelectorAll('.recharts-tooltip-item')].map(item => getComputedStyle(item).color), ['rgb(0, 0, 0)']);

  check('图表表面不进入键盘焦点序列',
    document.querySelectorAll('.recharts-surface[tabindex], .recharts-surface[role="application"]').length, 0);

  document.getElementById('results').textContent = btoa(unescape(encodeURIComponent(JSON.stringify({ results }))));
}
run();
