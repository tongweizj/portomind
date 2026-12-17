"use strict";
const { test } = require('node:test');
const assert = require('node:assert');
const historySync = require('@portomind/shared/tasks/historySync');

test('historySync 按符号列表抓取并限制并发', async () => {
  let active = 0;
  let maxActive = 0;
  const deps = {
    symbols: ['VOO', 'XEQT.TO', '510300', '159915', '588000'],
    getAssetsBySymbols: async () => [],
    concurrency: 3,
    fetchHistory: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 15));
      active -= 1;
      return [{ price: 1, timestamp: new Date() }];
    },
    saveHistory: async records => records.length
  };

  const results = await historySync(new Date('2026-01-01'), new Date('2026-08-25'), deps);
  assert.equal(results.length, 5);
  assert.ok(maxActive <= 3, `实际最大并发 ${maxActive} 应 <= 3`);
  assert.ok(results.every(result => !result.error));
});

test('historySync 单符号失败不中断其余', async () => {
  const deps = {
    symbols: ['VOO', 'BAD', '510300'],
    getAssetsBySymbols: async () => [],
    concurrency: 2,
    fetchHistory: async symbol => {
      if (symbol === 'BAD') {
        const error = new Error('not found');
        error.category = 'NOT_FOUND';
        error.retryable = false;
        throw error;
      }
      return [{ price: 1, timestamp: new Date() }];
    },
    saveHistory: async records => records.length
  };

  const results = await historySync(new Date('2026-01-01'), new Date('2026-08-25'), deps);
  assert.equal(results.length, 3);
  assert.equal(results.filter(result => result.error).length, 1);
  const failed = results.find(result => result.error);
  assert.equal(failed.symbol, 'BAD');
  assert.equal(failed.error.category, 'NOT_FOUND');
  assert.equal(failed.error.retryable, false);
});

test('historySync symbols 命中 DB 资产时传入资产对象（CN-FUND 走 market 路由）', async () => {
  const seen = [];
  const deps = {
    symbols: ['000191', 'VTI', 'UNKNOWN'],
    getAssetsBySymbols: async symbols => symbols
      .filter(symbol => symbol === '000191' || symbol === 'VTI')
      .map(symbol => ({ symbol, market: symbol === '000191' ? 'CN-FUND' : 'US' })),
    concurrency: 2,
    fetchHistory: async item => {
      if (typeof item === 'string') {
        seen.push({ symbol: item, isAsset: false });
        return [{ symbol: item, price: 1, timestamp: new Date() }];
      }
      assert.ok(item && item.symbol && item.market, 'DB 命中的符号应收到资产对象');
      seen.push({ symbol: item.symbol, isAsset: true });
      return [{ symbol: item.symbol, price: 1, timestamp: new Date() }];
    },
    saveHistory: async records => records.length
  };

  const results = await historySync(new Date('2026-01-01'), new Date('2026-08-25'), deps);
  assert.equal(results.length, 3);
  assert.ok(results.every(result => !result.error));
  const bySymbol = Object.fromEntries(seen.map(entry => [entry.symbol, entry]));
  assert.ok(bySymbol['000191'].isAsset, '000191 应通过资产对象（CN-FUND → 天天基金路由）');
  assert.ok(bySymbol['VTI'].isAsset);
  assert.equal(bySymbol['UNKNOWN'].isAsset, false, 'DB 未命中的符号退化为原始字符串');
});

test('未指定 symbols 时使用全部激活资产并传入资产对象', async () => {
  const deps = {
    getActiveAssets: async () => [
      { symbol: 'VOO', market: 'US' },
      { symbol: '510300', market: 'CN-SH' }
    ],
    concurrency: 2,
    fetchHistory: async asset => {
      assert.ok(asset && asset.symbol && asset.market, '应收到资产对象');
      return [{ symbol: asset.symbol, price: 1, timestamp: new Date() }];
    },
    saveHistory: async records => records.length
  };

  const results = await historySync(new Date('2026-01-01'), new Date('2026-08-25'), deps);
  assert.equal(results.length, 2);
  assert.ok(results.every(result => !result.error));
});

test('#140：历史写入带资产原币种，保留原因随结果返回', async () => {
  const seen = [];
  const results = await historySync(new Date('2026-01-01'), new Date('2026-01-31'), {
    getActiveAssets: async () => [{ symbol: 'VOO', market: 'US', currency: 'USD' }],
    fetchHistory: async () => [{ symbol: 'VOO.US', price: 1, timestamp: new Date() }],
    saveHistory: async (records, context) => {
      seen.push(context.assetCurrency);
      return { inserted: 0, updated: 0, unchanged: 0, retained: 1, reasons: { UNKNOWN_SOURCE: 1 } };
    }
  });
  assert.deepEqual(seen, ['USD']);
  assert.deepEqual(results[0].write.reasons, { UNKNOWN_SOURCE: 1 });
});

test('行情源区间内无任何行情：报告无数据，不记为成功 0 条', async () => {
  let written = 0;
  const [result] = await historySync(new Date('2026-01-01'), new Date('2026-01-31'), {
    getActiveAssets: async () => [{ symbol: 'VOO.US', market: 'US', currency: 'USD' }],
    fetchHistory: async () => [],
    saveHistory: async () => { written += 1; }
  });
  assert.deepEqual([result.count, result.error?.category, result.error?.retryable, written], [0, 'NO_DATA', false, 0]);
});
