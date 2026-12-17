// #147 行情请求限速与熔断：经真实请求入口（withMarketDataTimeout / fetcher）观察。
const test = require('node:test');
const assert = require('node:assert/strict');

const { configureProviderGate, resetProviderGate } = require('@portomind/shared/fetchers/providerGate');
const { withMarketDataTimeout } = require('@portomind/shared/fetchers/timeout');
const tiantian = require('@portomind/shared/fetchers/tiantianFetcher');

// 虚拟时钟：sleep 直接推进时间。
function fakeClock() {
  let at = 0;
  return {
    now: () => at,
    sleep: async ms => { await new Promise(resolve => setImmediate(resolve)); at += ms; },
    advance: ms => { at += ms; }
  };
}

function setup(overrides = {}) {
  const clock = fakeClock();
  resetProviderGate();
  configureProviderGate({
    now: clock.now, sleep: clock.sleep, random: () => 0,
    minIntervalMs: { EASTMONEY: 500, TIANTIAN: 800, YAHOO: 300 }, threshold: 3, cooldownMs: 60000,
    ...overrides
  });
  return clock;
}
test.afterEach(() => resetProviderGate());

const ok = (provider, clock, log) => withMarketDataTimeout(provider, async () => { log?.push([provider, clock.now()]); return 'ok'; });
const httpError = status => Object.assign(new Error('boom'), { response: { status } });
const fail = (provider, status = 502) => withMarketDataTimeout(provider, async () => { throw httpError(status); });

test('同一数据源相邻请求不小于最小间隔，不同数据源互不阻塞', async () => {
  const clock = setup();
  const log = [];
  await ok('EASTMONEY', clock, log);
  await ok('YAHOO', clock, log);
  await ok('EASTMONEY', clock, log);
  assert.deepEqual(log, [['EASTMONEY', 0], ['YAHOO', 0], ['EASTMONEY', 500]]);
});

test('天天基金翻页同样限速', async () => {
  const clock = setup();
  const at = [];
  const http = {
    get: async (url, { params }) => {
      at.push(clock.now());
      return { data: { TotalCount: 45, Data: { LSJZList: [{ FSRQ: `2024-01-0${params.pageIndex}`, DWJZ: '1.0' }] } } };
    }
  };
  await tiantian.fetchHistory('000001', '2024-01-01', '2024-03-01', http);
  assert.deepEqual(at, [0, 800, 1600]);
});

test('连续失败达到阈值后不再发请求；冷却后仅放行一次试探，成功即恢复', async () => {
  const clock = setup();
  for (let i = 0; i < 3; i += 1) await assert.rejects(fail('EASTMONEY'), { category: 'UPSTREAM' });

  let sent = 0;
  const send = () => withMarketDataTimeout('EASTMONEY', async () => { sent += 1; return 'ok'; });
  await assert.rejects(send(), { category: 'CIRCUIT_OPEN', retryable: false });
  assert.equal(sent, 0);
  await ok('YAHOO', clock);

  clock.advance(60000);
  let release;
  const probe = withMarketDataTimeout('EASTMONEY', () => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(send(), { category: 'CIRCUIT_OPEN' });
  release('ok');
  await probe;
  assert.equal(await send(), 'ok');
});

test('试探失败继续暂停', async () => {
  const clock = setup();
  for (let i = 0; i < 3; i += 1) await assert.rejects(fail('YAHOO', 429));
  clock.advance(60000);
  await assert.rejects(fail('YAHOO', 429), { category: 'RATE_LIMIT' });
  await assert.rejects(ok('YAHOO', clock), { category: 'CIRCUIT_OPEN' });
});

test('单个标的的 NOT_FOUND 或数据无效不触发熔断', async () => {
  const clock = setup();
  for (let i = 0; i < 6; i += 1) await assert.rejects(fail('EASTMONEY', 404), { category: 'NOT_FOUND' });
  assert.equal(await ok('EASTMONEY', clock), 'ok');
});

test('排队等待间隔期间熔断开启的请求不再发出', async () => {
  setup({ threshold: 1 });
  let sent = 0;
  const first = fail('EASTMONEY');
  const second = withMarketDataTimeout('EASTMONEY', async () => { sent += 1; });
  await assert.rejects(first, { category: 'UPSTREAM' });
  await assert.rejects(second, { category: 'CIRCUIT_OPEN' });
  assert.equal(sent, 0);
});

test('限速等待不计入请求超时', async () => {
  resetProviderGate();
  configureProviderGate({ minIntervalMs: { YAHOO: 60 }, random: () => 0 });
  await withMarketDataTimeout('YAHOO', async () => 'ok', 20);
  assert.equal(await withMarketDataTimeout('YAHOO', async () => 'ok', 20), 'ok');
});
