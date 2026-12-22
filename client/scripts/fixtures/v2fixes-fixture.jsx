// client/scripts/fixtures/v2fixes-fixture.jsx
//
// v2.0.0 修复票（#219 期初更正草稿版本、#221 估值依据单价精度）浏览器验收夹具。
// 只用于 client/scripts/verify-v2-fixes.cjs，不属于产品代码；全部为合成数据，axios adapter 模拟服务端。

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AccountOpening from '../../src/components/brokerageAccount/AccountOpening';
import ValuationBasisDialog from '../../src/components/brokerageAccount/ValuationBasisDialog';
import { MemoryRouter, Route, Routes } from 'react-router';
import ImportTransactions from '../../src/pages/Transaction/ImportTransactions';
import { api } from '../../src/services/api.client';
import SESSION_VIEW from './v2fixes-session-view.json';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail: String(detail) });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (predicate()) return; await act(() => sleep(25)); }
  throw new Error(`waitFor timeout: ${predicate}`);
}
const buttonByText = text => [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(text));
function typeInto(input, value) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
const mount = async (node) => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>));
  return { queryClient, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
};
const reply = (config, data, status = 200) => ({ data: { success: true, data }, status, statusText: 'OK', headers: {}, config });

// ───────── #219：两窗口更正期初 ─────────
const ACCOUNT = { id: 'acc-synthetic', alias: '合成账户', accountNumber: '90000001', broker: 'questrade' };
function openingDoc(revision, cash) {
  return { revision, state: 'active', statementDate: '2021-11-30', replayFrom: '2021-12-01', evidence: { documentLabel: '合成结单' },
    positions: [], cash: [{ currency: 'USD', amount: cash }], positionsComplete: true, cashComplete: true,
    coverage: { positions: 'complete', cash: 'complete', missing: [] }, corrections: [] };
}

async function scenarioOpening() {
  const server = { revision: 1, cash: 100 }; // 「窗口 B」通过改它来更新服务端
  const puts = [];
  api.defaults.adapter = async (config) => {
    if (config.url.endsWith('/opening') && config.method === 'get') return reply(config, openingDoc(server.revision, server.cash));
    if (config.url.endsWith('/opening') && config.method === 'put') {
      const body = JSON.parse(config.data);
      puts.push(body);
      if (body.baseRevision !== server.revision) {
        const error = new Error('conflict'); error.config = config;
        error.response = { status: 409, data: { success: false, code: 'OPENING_REVISION_CONFLICT', message: '期初版本已变化' }, headers: {} };
        throw error;
      }
      server.revision += 1; server.cash = body.cash[0].amount;
      return reply(config, { replayed: false, opening: openingDoc(server.revision, server.cash) });
    }
    throw new Error(`Unexpected request ${config.method} ${config.url}`);
  };
  const view = await mount(<AccountOpening account={ACCOUNT} />);
  await waitFor(() => buttonByText('更正期初'));
  await act(async () => buttonByText('更正期初').click());                      // 窗口 A 从第 1 版打开
  await waitFor(() => document.getElementById('opening-reason'));
  await act(async () => typeInto(document.getElementById('opening-reason'), '核对结单'));
  const cashInput = () => document.querySelector('input[aria-label="现金 1 金额"]');
  check('#219 窗口 A 以第 1 版打开，现金草稿为 100', cashInput().value === '100', cashInput().value);

  server.revision = 2; server.cash = 900;                                         // 窗口 B 保存：第 2 版 900 USD
  await act(async () => view.queryClient.invalidateQueries());                    // 窗口 A 的期初查询刷新到第 2 版
  await waitFor(() => document.body.textContent.includes('已禁止提交'));
  check('#219 刷新后仍可看到旧草稿（100），并提示版本已变', cashInput().value === '100' && document.body.textContent.includes('第 2 版'), document.body.textContent.match(/期初已在别处[^。]*/)?.[0]);
  const submit = buttonByText('保存更正');
  check('#219 旧草稿的「保存更正」被禁用，没有任何 PUT 发出', submit.disabled && puts.length === 0, `disabled=${submit.disabled} puts=${puts.length}`);
  await act(async () => submit.click());
  check('#219 强行点击也不提交（puts 仍为 0），服务端当前版本与金额保持第 2 版 / 900', puts.length === 0 && server.revision === 2 && server.cash === 900, JSON.stringify({ puts: puts.length, ...server }));

  await act(async () => buttonByText('加载新版本').click());                      // 主动重新加载
  await waitFor(() => cashInput().value === '900');
  check('#219 重新加载后表单为第 2 版（900），警告消失', !document.body.textContent.includes('已禁止提交'), cashInput().value);
  await act(async () => typeInto(document.getElementById('opening-reason'), '以第 2 版更正'));
  await act(async () => typeInto(cashInput(), '950'));
  await act(async () => buttonByText('保存更正').click());
  await waitFor(() => puts.length === 1);
  check('#219 重新加载后的保存带 baseRevision=2，服务端成为第 3 版 / 950', puts[0].baseRevision === 2 && server.revision === 3 && server.cash === 950,
    JSON.stringify({ baseRevision: puts[0].baseRevision, cash: puts[0].cash, serverRevision: server.revision, serverCash: server.cash }));
  await view.unmount();
}

// ───────── #220：重新打开的 Questrade 批次，映射按服务端批次格式保存 ─────────
async function scenarioImportFormat() {
  const puts = [];
  const mappingGets = [];
  api.defaults.adapter = async (config) => {
    const url = config.url;
    if (url === '/source-accounts/acc-synthetic') return reply(config, { id: 'acc-synthetic', alias: '合成 QT 账户', broker: 'questrade', accountNumber: '90000001', profileStatus: 'complete' });
    if (url === '/transactions/import/format') return reply(config, { formats: ['standard', 'wealthsimple', 'questrade'], binaryFormats: ['questrade'], timeZoneChoices: [], columns: [] });
    if (url.endsWith('/import/sessions') && config.method === 'get') return reply(config, []);
    if (url.endsWith('/import/sessions/synthetic-session-1') && config.method === 'get') return reply(config, SESSION_VIEW);
    if (url.endsWith('/import/symbol-mappings') && config.method === 'get') { mappingGets.push(config.params?.format); return reply(config, []); }
    if (url.endsWith('/import/symbol-mappings') && config.method === 'put') {
      const body = JSON.parse(config.data); puts.push(body);
      return reply(config, { id: 'm1', broker: 'questrade', format: body.format, key: body.key, assetSymbol: body.assetSymbol, evidence: body.evidence });
    }
    throw new Error(`Unexpected request ${config.method} ${url}`);
  };
  const view = await mount(
    <MemoryRouter initialEntries={['/accounts/acc-synthetic/import?session=synthetic-session-1']}>
      <Routes><Route path="/accounts/:id/import" element={<ImportTransactions />} /></Routes>
    </MemoryRouter>);
  const selectByLabel = label => [...document.querySelectorAll('select')].find(el => el.closest('label')?.textContent.includes(label));
  await waitFor(() => document.querySelector('select[aria-label^="为 Z"]'));
  const formatSelect = selectByLabel('报表格式');
  check('#220 重新打开批次后「报表格式」显示服务端批次格式 questrade 并被锁定', formatSelect.value === 'questrade' && formatSelect.disabled, `value=${formatSelect.value} disabled=${formatSelect.disabled}`);
  check('#220 已核实映射清单按批次格式读取（format=questrade）', mappingGets.every(f => f === 'questrade') && mappingGets.length > 0, JSON.stringify(mappingGets));

  // 即使绕过禁用强行把页面选项改成 standard，映射请求仍使用批次格式
  const nativeSelect = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
  await act(async () => { nativeSelect.call(formatSelect, 'standard'); formatSelect.dispatchEvent(new Event('change', { bubbles: true })); });
  const pick = document.querySelector('select[aria-label^="为 Z"]');
  await act(async () => { nativeSelect.call(pick, 'SYNU.US'); pick.dispatchEvent(new Event('change', { bubbles: true })); });
  await waitFor(() => document.querySelector('input[aria-label$="依据凭据"]'));
  await act(async () => typeInto(document.querySelector('input[aria-label$="依据凭据"]'), '2021-11 月结单（合成）'));
  await act(async () => buttonByText('保存映射').click());
  await waitFor(() => puts.length === 1);
  check('#220 映射写入请求 format 为服务端批次格式 questrade（页面选项被强行改为 standard 也不影响）', puts[0].format === 'questrade', JSON.stringify({ format: puts[0].format, key: puts[0].key, assetSymbol: puts[0].assetSymbol }));
  await view.unmount();
}

// ───────── #221：估值依据单价精度 ─────────
const rowOf = (symbol, currency, price, quantity, marketValue, extra = {}) => ({ symbol, currency, price, quantity, marketValue, priceDate: price == null ? null : '2026-12-21', ...extra });
async function scenarioValuation() {
  const valuation = {
    asOf: '2026-12-22T15:00:00.000Z', missing: [{ currency: 'USD', code: 'PRICE_MISSING', symbols: ['NOPX.US'] }],
    holdings: [
      rowOf('SYNP.US', 'USD', 12.3456, 1000, 12345.6),
      rowOf('SYNC.TO', 'CAD', 30, 10, 300),
      rowOf('SYNH.HK', 'HKD', 7.12345, 100, 712.345),
      rowOf('NOPX.US', 'USD', null, 5, null),
      rowOf('LONG.US', 'USD', 12.123456789, 1000, 12123.46, { priceBasis: 'current' }),
      rowOf('TINY.US', 'USD', 0.000000001, 1000000000, 1, { priceBasis: 'previous-trading-day', priceDate: '2026-12-19' }),
      rowOf('FALL.US', 'USD', 20.5, 10, 205, { priceBasis: 'earlier', priceDate: '2026-12-10' }),
    ],
    byCurrency: [{ currency: 'USD', amount: 12345.6, rate: 7.1, rateDate: '2026-12-22', rateSource: 'valet', cnyValue: 87654.2 }],
  };
  api.defaults.adapter = async (config) => { throw new Error(`打开估值依据不得再请求：${config.method} ${config.url}`); };
  const view = await mount(<ValuationBasisDialog valuation={valuation} onClose={() => {}} />);
  const rows = [...document.querySelectorAll('tbody tr')].map(tr => [...tr.children].map(td => td.textContent.trim()));
  const byName = Object.fromEntries(rows.map(r => [r[0], r]));
  const syn = byName['SYNP.US'];
  const shownPrice = Number(syn[2].replace('$', ''));
  const recomputed = (shownPrice * 1000).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  check('#221 采用价格显示 $12.3456，实际报价日一致', syn[2] === '$12.3456' && syn[3] === '2026-12-21', JSON.stringify(syn));
  check('#221 按显示单价 × 1,000 复算 12,345.60 USD，与同次响应原币市值一致', recomputed === '12,345.60' && syn[5] === '12,345.60 USD', `${recomputed} vs ${syn[5]}`);
  check('#221 CAD 普通报价 C$30.00，HKD 保留 HK$7.12345', byName['SYNC.TO'][2] === 'C$30.00' && byName['SYNH.HK'][2] === 'HK$7.12345', `${byName['SYNC.TO'][2]} / ${byName['SYNH.HK'][2]}`);
  check('#221 缺价仍显示「—」，原币市值「—」', byName['NOPX.US'][2] === '—' && byName['NOPX.US'][5] === '—', JSON.stringify(byName['NOPX.US']));
  check('#221 12.123456789 原样显示，不舍入成 12.12345679', byName['LONG.US'][2] === '$12.123456789', byName['LONG.US'][2]);
  const tiny = byName['TINY.US'];
  const tinyShown = Number(tiny[2].replace('$', ''));
  check('#221 0.000000001 显示为 $0.000000001（不是 $0.00），× 1,000,000,000 复算 1.00 USD，与原币市值一致',
    tiny[2] === '$0.000000001' && (tinyShown * 1e9).toFixed(2) === '1.00' && tiny[5] === '1.00 USD', JSON.stringify(tiny));
  check('#221 报价回退：上一交易日 / 更早报价仍显示实际报价日与依据，单价不受影响',
    tiny[3] === '2026-12-19' && tiny[4] === '上一交易日报价' && byName['FALL.US'][2] === '$20.50' && byName['FALL.US'][3] === '2026-12-10' && byName['FALL.US'][4] === '更早的报价',
    JSON.stringify([tiny.slice(2, 5), byName['FALL.US'].slice(2, 5)]));
  check('#221 摘要计算时点与面板来自同一次响应，无额外请求', document.querySelector('[data-testid="basis-as-of"]')?.textContent.length > 0);
  await view.unmount();

  // 刷新换价：同一面板收到新响应（12.3456 → 13.0001），单价随之更新
  const next = { ...valuation, asOf: '2026-12-22T16:00:00.000Z', holdings: [rowOf('SYNP.US', 'USD', 13.0001, 1000, 13000.1)], missing: [] };
  const firstShown = [...document.querySelectorAll('tbody tr')].length; // 上一个面板已卸载，页面无残留
  check('#221 换价前面板已卸载，无残留行', firstShown === 0, firstShown);
  const view2 = await mount(<ValuationBasisDialog valuation={next} onClose={() => {}} />);
  const cells = [...document.querySelectorAll('tbody tr')][0].children;
  check('#221 刷新换价后单价 $13.0001、原币市值 13,000.10 USD', cells[2].textContent === '$13.0001' && cells[5].textContent === '13,000.10 USD', `${cells[2].textContent} / ${cells[5].textContent}`);
  await view2.unmount();
}

async function main() {
  const failures = [];
  for (const scenario of [scenarioOpening, scenarioImportFormat, scenarioValuation]) {
    try { await scenario(); } catch (error) { failures.push(error?.stack || String(error)); }
  }
  const bytes = new TextEncoder().encode(JSON.stringify({ results, failures }));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  document.getElementById('results').textContent = btoa(binary);
}
main();
