const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fetchLaunchDate } = require('@portomind/shared/fetchers/launchDateFetcher');
const { backfillLaunchDates } = require('@portomind/shared/tasks/launchDateFetch');
const Asset = require('@portomind/shared/models/asset');

function yahooQuotes(result) {
  return '<script type="application/json" data-sveltekit-fetched>' +
    JSON.stringify({ body: JSON.stringify({ quoteResponse: { result } }) }) + '</script>';
}

test('按实际网页字段读取正确标的的成立日或上市日', async () => {
  const pages = {
    'https://fundf10.eastmoney.com/001180.html': '<th>基金代码</th><td>001180（前端）<label>成立日期：<span>2015-05-06</span></label>',
    'https://finance.yahoo.com/quote/VOO/': yahooQuotes([{ symbol: 'VOO', quoteType: 'ETF', firstTradeDateMilliseconds: 1284039000000 }]) +
      '<p title="2010-09-07">2010-09-07</p> <h3>Inception Date</h3>',
    'https://ca.finance.yahoo.com/quote/VFV.TO/': yahooQuotes([{ symbol: 'VFV.TO', quoteType: 'ETF', firstTradeDateMilliseconds: 1352385000000 }]) +
      '<p title="2012-11-02">2012-11-02</p> <h3>Inception Date</h3>',
    'https://finance.yahoo.com/quote/0700.HK/': yahooQuotes([{ symbol: 'OTHER', firstTradeDateMilliseconds: 1 }]) +
      yahooQuotes([{ symbol: '0700.HK', quoteType: 'EQUITY', firstTradeDateMilliseconds: 1087349400000 }])
  };
  const http = { get: async url => ({ data: pages[url] }) };
  for (const [symbol, market, day] of [
    ['001180.CN', 'CN-FUND', '2015-05-06'], ['VOO.US', 'US', '2010-09-07'],
    ['VFV.TO', 'CA', '2012-11-02'], ['0700.HK', 'HK', '2004-06-16']
  ]) {
    assert.equal((await fetchLaunchDate({ symbol, market }, { http })).launchDate.toISOString(), `${day}T12:00:00.000Z`);
  }
  assert.equal((await fetchLaunchDate({ symbol: '0701.HK', market: 'HK' }, { http })).reason, 'DATE_NOT_FOUND');
  assert.equal((await fetchLaunchDate({ symbol: 'BTC', market: 'CRYPTO' }, { http })).reason, 'SOURCE_UNSUPPORTED');
});

// 按请求的 secid 返回东方财富报价接口的实际响应结构；未登记的 secid 视为无此证券。
function eastmoneyHttp(quotes) {
  return { get: async (url, { params }) => ({ data: { rc: 0, data: quotes[params.secid] ?? null } }) };
}

test('沪深股票按市场和代码读取首次上市日期', async () => {
  const http = eastmoneyHttp({
    '1.600519': { f57: '600519', f58: '贵州茅台', f107: 1, f189: 20010827 },
    '0.000001': { f57: '000001', f58: '平安银行', f107: 0, f189: 19910403 }
  });
  for (const [symbol, market, day] of [['600519.SS', 'CN-SH', '2001-08-27'], ['000001.SZ', 'CN-SZ', '1991-04-03']]) {
    const found = await fetchLaunchDate({ symbol, market }, { http });
    assert.equal(found.launchDate?.toISOString(), `${day}T12:00:00.000Z`);
    assert.equal(found.provider, 'EASTMONEY');
  }
});

test('沪深返回的代码或市场与资产不一致时不取日期', async () => {
  const http = eastmoneyHttp({
    '1.600519': { f57: '600000', f107: 1, f189: 19991110 },
    '0.000001': { f57: '000001', f107: 1, f189: 19910403 }
  });
  for (const [symbol, market] of [['600519.SS', 'CN-SH'], ['000001.SZ', 'CN-SZ']]) {
    assert.deepEqual(await fetchLaunchDate({ symbol, market }, { http }), { provider: 'EASTMONEY', reason: 'SYMBOL_MISMATCH' });
  }
});

test('沪深无此证券、缺日期或日期无效时保留为空并给出原因', async () => {
  const asset = { symbol: '600519.SS', market: 'CN-SH' };
  const now = new Date('2026-12-16T12:00:00Z');
  for (const [quote, reason] of [
    [null, 'DATE_NOT_FOUND'],
    [{ f57: '600519', f107: 1, f189: '-' }, 'DATE_NOT_FOUND'],
    [{ f57: '600519', f107: 1, f189: 0 }, 'DATE_NOT_FOUND'],
    [{ f57: '600519', f107: 1 }, 'DATE_NOT_FOUND'],
    [{ f57: '600519', f107: 1, f189: 20011327 }, 'DATE_INVALID'],
    [{ f57: '600519', f107: 1, f189: 20270101 }, 'DATE_INVALID']
  ]) {
    const http = eastmoneyHttp({ '1.600519': quote });
    assert.deepEqual(await fetchLaunchDate(asset, { http, now }), { provider: 'EASTMONEY', reason }, JSON.stringify(quote));
  }
});

test('沪深主报价地址失败时改用备用地址；全部失败时记录原因且不写库', async (t) => {
  const write = t.mock.method(Asset, 'updateOne', async () => ({ modifiedCount: 1 }));
  const quotes = eastmoneyHttp({ '1.600519': { f57: '600519', f107: 1, f189: 20010827 } });
  const notFound = () => Object.assign(new Error('Request failed'), { response: { status: 404 } });
  const fallback = {
    get: async (url, options) => {
      if (url.startsWith('https://push2.')) throw notFound();
      return quotes.get(url, options);
    }
  };
  const asset = { symbol: '600519.SS', market: 'CN-SH' };
  assert.equal((await fetchLaunchDate(asset, { http: fallback })).launchDate?.toISOString(), '2001-08-27T12:00:00.000Z');

  const down = { get: async () => { throw notFound(); } };
  const report = await backfillLaunchDates({
    apply: true,
    dependencies: { listAssets: async () => [asset], fetchDate: row => fetchLaunchDate(row, { http: down }) }
  });
  assert.deepEqual(report.results, [
    { symbol: '600519.SS', market: 'CN-SH', status: 'FAILED', provider: 'EASTMONEY', reason: 'NOT_FOUND' }
  ]);
  assert.equal(write.mock.callCount(), 0);
});

test('预览不写库，应用仅填仍缺失的日期并保留未知原因', async (t) => {
  const date = new Date('2010-09-07T12:00:00Z');
  const found = { _id: 'found', symbol: 'VOO.US', market: 'US' };
  const unknown = { _id: 'unknown', symbol: 'OTHER.US', market: 'US' };
  const saved = { _id: 'saved', symbol: 'EXISTING.US', market: 'US', launchDate: date };
  const write = t.mock.method(Asset, 'updateOne', async () => ({ modifiedCount: 1 }));
  const dependencies = {
    listAssets: async () => [found, unknown, saved],
    fetchDate: async asset => {
      assert.notEqual(asset, saved);
      return asset === found ? { launchDate: date, provider: 'YAHOO' } : { reason: 'DATE_NOT_FOUND', provider: 'YAHOO' };
    }
  };
  const preview = await backfillLaunchDates({ dependencies });
  assert.deepEqual(preview.results.map(row => row.status), ['PREVIEW', 'UNKNOWN', 'PRESERVED']);
  assert.equal(write.mock.callCount(), 0);
  const applied = await backfillLaunchDates({ apply: true, dependencies });
  assert.deepEqual(applied.results.map(row => row.status), ['UPDATED', 'UNKNOWN', 'PRESERVED']);
  assert.equal(applied.results[1].reason, 'DATE_NOT_FOUND');
  const [filter, update] = write.mock.calls[0].arguments;
  assert.deepEqual(filter, { _id: 'found', symbol: 'VOO.US', market: 'US', active: true, launchDate: null });
  assert.equal(update.$set.launchDate, date);
  // 同一次写入带上重新评估意图（#143）。
  assert.ok(update.$set['historyImport.launchKey']);
  assert.deepEqual(Object.keys(update.$set), ['launchDate', 'historyImport.launchKey']);
});
