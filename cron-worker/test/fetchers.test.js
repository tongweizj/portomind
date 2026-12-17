"use strict";
// fetcher 单测：通过注入 http 客户端验证 host 回退与错误分类。
// 关键场景：host1 超时挂起时，host2 仍有机会被调用（双重超时 bug 的回归测试）。
// 必须在 require fetcher 之前设置 MARKET_DATA_TIMEOUT_MS（timeout.js 在模块加载时读取）。

process.env.MARKET_DATA_TIMEOUT_MS = '50';

const { test } = require('node:test');
const assert = require('node:assert');
const yahooFetcher = require('@portomind/shared/fetchers/yahooFetcher');
const eastmoneyFetcher = require('@portomind/shared/fetchers/eastmoneyFetcher');
const tiantianFetcher = require('@portomind/shared/fetchers/tiantianFetcher');

// 永不 resolve 的 Promise，模拟上游挂起（超时由 withMarketDataTimeout 的计时器触发）。
const hang = () => new Promise(() => {});

// 可注入的 http 客户端：记录被调用的 URL 与选项，并按 handler 返回/拒绝。
function mockHttp(handler) {
  const calls = [];
  const callsOptions = [];
  return {
    calls,
    callsOptions,
    async get(url, options) {
      calls.push(url);
      callsOptions.push(options);
      return handler(url, options);
    }
  };
}

test('Yahoo：host1 超时挂起时回退 host2', async () => {
  const http = mockHttp(url => {
    if (url.includes('query1')) return hang();
    return {
      data: {
        chart: {
          result: [{ meta: { symbol: 'VOO', regularMarketPrice: 123.45, currency: 'USD' } }]
        }
      }
    };
  });

  const result = await yahooFetcher.fetchLatest('VOO', http);
  assert.equal(result.price, 123.45);
  assert.equal(result.market, 'US');
  assert.equal(http.calls.length, 2, 'host2 应被调用');
  assert.ok(http.calls[0].includes('query1'));
  assert.ok(http.calls[1].includes('query2'));
});

test('Yahoo：host1 限流(429)时回退 host2', async () => {
  const http = mockHttp(url => {
    if (url.includes('query1')) return Promise.reject({ response: { status: 429 } });
    return { data: { chart: { result: [{ meta: { regularMarketPrice: 50 } }] } } };
  });

  const result = await yahooFetcher.fetchLatest('XEQT.TO', http);
  assert.equal(result.price, 50);
  assert.equal(result.market, 'CA');
  assert.equal(http.calls.length, 2);
});

test('Yahoo：全部 host 超时抛 TIMEOUT 且可重试', async () => {
  const http = mockHttp(() => hang());
  await assert.rejects(
    yahooFetcher.fetchLatest('VOO', http),
    err => {
      assert.equal(err.category, 'TIMEOUT');
      assert.equal(err.retryable, true);
      return true;
    }
  );
  assert.equal(http.calls.length, 2, '两个 host 都应被尝试');
});

test('Yahoo：fetchHistory host1 超时回退 host2', async () => {
  const ts = Math.floor(new Date('2024-08-01T00:00:00Z').getTime() / 1000);
  const http = mockHttp(url => {
    if (url.includes('query1')) return hang();
    return {
      data: {
        chart: {
          result: [{ timestamp: [ts, ts + 86400], indicators: { quote: [{ close: [100, 101] }] } }]
        }
      }
    };
  });

  const records = await yahooFetcher.fetchHistory('VOO', new Date('2024-08-01'), new Date('2024-08-02'), http);
  assert.equal(records.length, 2);
  assert.equal(records[0].price, 100);
  assert.equal(records[1].price, 101);
  assert.equal(records[0].symbol, 'VOO');
  assert.equal(http.calls.length, 2);
});

test('Eastmoney：push2 超时挂起时回退 push2delay', async () => {
  const http = mockHttp(url => {
    if (url.includes('push2.eastmoney.com')) return hang();
    return {
      data: {
        data: { f43: 12345, f59: 3, f57: '510300', f58: '沪深300ETF', f107: 1, f86: 1600000000 }
      }
    };
  });

  const result = await eastmoneyFetcher.fetchLatest('510300', http);
  assert.equal(result.price, 12.345); // f43 / 10^f59
  assert.equal(result.market, 'CN-SH');
  assert.equal(result.currency, 'CNY');
  assert.equal(http.calls.length, 2);
});

test('Eastmoney：全部 host 超时抛 TIMEOUT', async () => {
  const http = mockHttp(() => hang());
  await assert.rejects(
    eastmoneyFetcher.fetchLatest('510300', http),
    err => {
      assert.equal(err.category, 'TIMEOUT');
      assert.equal(err.provider, 'EASTMONEY');
      return true;
    }
  );
});

test('Eastmoney：fetchHistory 解析 K 线', async () => {
  const http = mockHttp(() => ({
    data: {
      data: { klines: ['2024-08-01,1.0,1.1,1.2,1.3,100', '2024-08-02,1.1,1.2,1.3,1.4,200'] }
    }
  }));

  const records = await eastmoneyFetcher.fetchHistory('510300', new Date('2024-08-01'), new Date('2024-08-02'), http);
  assert.equal(records.length, 2);
  assert.equal(records[0].price, 1.1);
  assert.equal(records[0].symbol, '510300');
  assert.equal(records[0].timestamp.toISOString().slice(0, 10), '2024-08-01');
});

test('Tiantian：fetchLatest 取最近一期单位净值', async () => {
  const http = mockHttp(() => ({
    data: {
      Data: { LSJZList: [{ FSRQ: '2026-08-25', DWJZ: '1.3596' }] },
      TotalCount: 1
    }
  }));

  const result = await tiantianFetcher.fetchLatest('000191', http);
  assert.equal(result.price, 1.3596);
  assert.equal(result.market, 'CN-FUND');
  assert.equal(result.currency, 'CNY');
  assert.equal(result.timestamp.toISOString().slice(0, 10), '2026-08-25');
  assert.equal(http.callsOptions[0].params.fundCode, '000191');
  assert.equal(http.callsOptions[0].params.pageSize, 1);
});

test('Tiantian：查无净值抛 NOT_FOUND 且不可重试', async () => {
  const http = mockHttp(() => ({ data: { Data: { LSJZList: [] }, TotalCount: 0 } }));
  await assert.rejects(
    tiantianFetcher.fetchLatest('999999', http),
    err => {
      assert.equal(err.category, 'NOT_FOUND');
      assert.equal(err.provider, 'TIANTIAN');
      assert.equal(err.retryable, false);
      return true;
    }
  );
});

test('Tiantian：非法响应抛 INVALID_RESPONSE', async () => {
  const http = mockHttp(() => ({ data: {} }));
  await assert.rejects(
    tiantianFetcher.fetchLatest('000191', http),
    err => {
      assert.equal(err.category, 'INVALID_RESPONSE');
      assert.equal(err.retryable, false);
      return true;
    }
  );
});

test('Tiantian：fetchHistory 分页解析净值', async () => {
  let page = 0;
  const http = mockHttp(() => {
    page += 1;
    return {
      data: {
        Data: { LSJZList: [{ FSRQ: '2026-08-25', DWJZ: '1.3596' }, { FSRQ: '2026-08-24', DWJZ: '1.3596' }] },
        TotalCount: 2
      }
    };
  });

  const records = await tiantianFetcher.fetchHistory('000191', new Date('2026-08-20T12:00:00Z'), new Date('2026-08-25T12:00:00Z'), http);
  assert.equal(records.length, 2);
  assert.equal(records[0].price, 1.3596);
  assert.equal(records[1].price, 1.3596);
  assert.equal(records[0].symbol, '000191');
  assert.equal(records[0].timestamp.toISOString().slice(0, 10), '2026-08-25');
  assert.equal(http.calls.length, 1);
  assert.equal(http.callsOptions[0].params.pageSize, 20);
  assert.ok(http.callsOptions[0].params.startDate === '2026-08-20');
  assert.ok(http.callsOptions[0].params.endDate === '2026-08-25');
});

test('Tiantian：fetchHistory 超出单页(20 条)时分页取全', async () => {
  let page = 0;
  const http = mockHttp(() => {
    page += 1;
    if (page === 1) {
      const list = Array.from({ length: 20 }, (_, i) => ({ FSRQ: `2026-07-${String(31 - i).padStart(2, '0')}`, DWJZ: '1.0' }));
      return { data: { Data: { LSJZList: list }, TotalCount: 22 } };
    }
    return {
      data: {
        Data: { LSJZList: [{ FSRQ: '2026-07-09', DWJZ: '1.1' }, { FSRQ: '2026-07-08', DWJZ: '1.2' }] },
        TotalCount: 22
      }
    };
  });

  const records = await tiantianFetcher.fetchHistory('000191', new Date('2026-07-01T12:00:00Z'), new Date('2026-08-25T12:00:00Z'), http);
  assert.equal(records.length, 22);
  assert.equal(http.calls.length, 2);
  assert.equal(http.callsOptions[1].params.pageIndex, 2);
});

// ---- #140：价格口径（实际收盘价 / 单位净值、原币种、当地业务日） ----

test('Eastmoney：历史 K 线请求不复权，记录带人民币币种', async () => {
  let params;
  const http = mockHttp((url, options) => {
    params = options.params;
    return { data: { data: { klines: ['2024-01-02,1715.00,1685.01'] } } };
  });
  const records = await eastmoneyFetcher.fetchHistory('600519', new Date('2024-01-02'), new Date('2024-01-02'), http);
  assert.equal(params.fqt, 0);
  assert.deepEqual([records[0].price, records[0].currency], [1685.01, 'CNY']);
});

// 样例取自 Yahoo chart API 的 AAPL 2020-08-27/28/31（4:1 拆股于 08-31 生效）。
test('Yahoo：还原拆股复权，得到交易当日实际收盘价', async () => {
  const http = mockHttp(() => ({
    data: { chart: { result: [{
      meta: { currency: 'USD', priceHint: 2, exchangeTimezoneName: 'America/New_York' },
      timestamp: [1598535000, 1598621400, 1598880600],
      events: { splits: { 1598880600: { date: 1598880600, numerator: 4, denominator: 1 } } },
      indicators: { quote: [{ close: [125.01000213623047, 124.80750274658203, 129.0399932861328] }] }
    }] } }
  }));
  const records = await yahooFetcher.fetchHistory('AAPL', new Date('2020-08-27'), new Date('2020-08-29'), http);
  // 拆股在区间之后：查询须延伸到当前才能拿到拆股事件，返回值仍裁到请求区间
  assert.ok(http.callsOptions[0].params.period2 > Date.parse('2026-01-01') / 1000);
  assert.equal(http.callsOptions[0].params.events, 'split');
  assert.deepEqual(records.map(r => [r.timestamp.toISOString().slice(0, 10), r.price, r.currency]),
    [['2020-08-27', 500.04, 'USD'], ['2020-08-28', 499.23, 'USD']]);
});

test('Yahoo：拆股比例不可用时拒绝整段历史，并说明原因', async () => {
  const http = mockHttp(() => ({
    data: { chart: { result: [{
      meta: { currency: 'USD' }, timestamp: [1598535000],
      events: { splits: { 1: { date: 1598880600 } } },
      indicators: { quote: [{ close: [125] }] }
    }] } }
  }));
  await assert.rejects(
    yahooFetcher.fetchHistory('AAPL', new Date('2020-08-27'), new Date('2020-08-28'), http),
    { category: 'INVALID_RESPONSE', message: /split/ });
});

test('Yahoo：历史日期按交易所当地日期', async () => {
  const http = mockHttp(() => ({
    data: { chart: { result: [{
      meta: { currency: 'HKD', exchangeTimezoneName: 'Asia/Hong_Kong' },
      // 香港 2024-01-02 00:00 = UTC 2024-01-01T16:00Z
      timestamp: [Date.parse('2024-01-01T16:00:00Z') / 1000],
      indicators: { quote: [{ close: [290] }] }
    }] } }
  }));
  const [record] = await yahooFetcher.fetchHistory('0700.HK', new Date('2024-01-01'), new Date('2024-01-03'), http);
  assert.equal(record.timestamp.toISOString().slice(0, 10), '2024-01-02');
});

test('Tiantian：历史为单位净值（非累计净值），记录带人民币币种', async () => {
  const http = mockHttp(() => ({
    data: { Data: { LSJZList: [{ FSRQ: '2024-01-05', DWJZ: '0.7510', LJJZ: '3.3140' }] }, TotalCount: 1 }
  }));
  const [record] = await tiantianFetcher.fetchHistory('000001', new Date('2024-01-05'), new Date('2024-01-05'), http);
  assert.deepEqual([record.price, record.currency], [0.751, 'CNY']);
});
