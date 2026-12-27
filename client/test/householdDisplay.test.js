// TASK-179 / TASK-180：逐户概要与账户摘要的展示口径、侧栏点击规则。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountAmountText, formatCnyFixed, groupSubtotalText, groupTitle, splitGroups, INCOMPLETE_TEXT } from '../src/utils/householdDisplay.js';
import { parentClick } from '../src/utils/sidebarNav.js';

test('账户行固定两位小数；缺项「—」', () => {
  assert.equal(formatCnyFixed(100), '¥100.00');
  assert.equal(formatCnyFixed(20800), '¥20,800.00');
  assert.equal(formatCnyFixed(200.01), '¥200.01');
  assert.equal(formatCnyFixed(null), '—');
});

test('估值不完整的账户显示「—（估值不完整）」，不显示可估值部分', () => {
  assert.equal(INCOMPLETE_TEXT, '—（估值不完整）');
  assert.equal(accountAmountText({ cnyValue: null, valuedCnyValue: 5200, incomplete: true }), '—（估值不完整）');
  assert.equal(accountAmountText({ cnyValue: 12800, incomplete: false }), '¥12,800.00');
  assert.equal(accountAmountText({ cnyValue: null, incomplete: false }), '—（估值不完整）', '缺值同样不当 0 显示');
  assert.equal(accountAmountText({ cnyValue: 0, incomplete: false }), '¥0.00');
});

test('组合小计缺项显示「—（估值不完整）」', () => {
  assert.equal(groupSubtotalText({ cnyValue: 20800 }), '¥20,800.00');
  assert.equal(groupSubtotalText({ cnyValue: null }), '—（估值不完整）');
});

test('组合数含有成员的归档组合、不含未分配；未分配无成员时不出现', () => {
  const groups = [
    { portfolioId: 'a', name: '加拿大长钱', accountCount: 2 },
    { portfolioId: 'b', name: '旧组合', archived: true, accountCount: 1 },
    { portfolioId: null, name: '未分配账户', accountCount: 1 }
  ];
  const { portfolios, unassigned, portfolioCount } = splitGroups(groups);
  assert.equal(portfolioCount, 2);
  assert.deepEqual(portfolios.map(groupTitle), ['加拿大长钱', '旧组合（已归档）']);
  assert.equal(unassigned.name, '未分配账户');
  assert.equal(splitGroups(groups.slice(0, 2)).unassigned, null);
  assert.deepEqual(splitGroups(undefined), { portfolios: [], unassigned: null, portfolioCount: 0 });
});

test('侧栏：收起时点击 → 展开并进入落点；展开时点击 → 只收起，不跳转', () => {
  assert.deepEqual(parentClick(false), { expanded: true, navigate: true });
  assert.deepEqual(parentClick(true), { expanded: false, navigate: false });
});

// #201 估值依据：展示文案只翻译服务端字段，不推算
test('rateSourceText 把来源翻成中文，未知来源原样保留', async () => {
  const { rateSourceText } = await import('../src/utils/householdDisplay.js');
  assert.equal(rateSourceText('er-api'), 'er-api（备份源）');
  assert.equal(rateSourceText('valet'), 'Valet（加拿大央行）');
  assert.equal(rateSourceText('h10'), 'H.10（美联储）');
  assert.equal(rateSourceText('manual'), '人工录入');
  assert.equal(rateSourceText('x'), 'x');
  assert.equal(rateSourceText(null), '—');
});

test('priceBasisText：缺价「无报价」；当日、上一交易日、更早各自标注', async () => {
  const { priceBasisText } = await import('../src/utils/householdDisplay.js');
  assert.equal(priceBasisText({ price: null }), '无报价');
  assert.equal(priceBasisText({ price: 100, priceBasis: 'current' }), '当日报价');
  assert.equal(priceBasisText({ price: 100, priceBasis: 'previous-trading-day' }), '上一交易日报价');
  assert.equal(priceBasisText({ price: 98, priceBasis: 'earlier' }), '更早的报价');
  assert.equal(priceBasisText({ price: 98, priceBasis: null }), '报价日期无法判断');
});

test('missingReasonText：缺价、账本不成立、缺汇率、现金缺金额', async () => {
  const { missingReasonText } = await import('../src/utils/householdDisplay.js');
  assert.deepEqual(missingReasonText({ currency: 'USD', code: 'VALUE_MISSING', symbols: [{ symbol: 'AAPL.US', reason: 'PRICE_MISSING' }, { symbol: 'X', reason: 'LEDGER_INVALID' }], cashMissing: true }),
    ['AAPL.US：缺最新价', 'X：流水无法推算出持仓', '现金缺金额']);
  assert.deepEqual(missingReasonText({ currency: 'CAD', code: 'FX_RATE_MISSING', symbols: [], cashMissing: false }), ['缺参考汇率']);
});

// #255 最新估值缺汇率：显示所需报价日与仅供参考的最近报价
test('missingReasonText：缺汇率显示所需报价日与仅供参考报价（含同步日期说明）；仅处理 FX_RATE_MISSING', async () => {
  const { missingReasonText } = await import('../src/utils/householdDisplay.js');
  assert.deepEqual(
    missingReasonText({
      currency: 'CAD', code: 'FX_RATE_MISSING', symbols: [], cashMissing: false,
      rateStatus: 'overdue', requiredDate: '2026-12-24',
      referenceQuote: { date: '2026-12-23', rateToCny: 5.25, source: 'valet', sourceLabel: 'Valet', dateBasis: 'quote' }
    }),
    ['缺 2026-12-24 参考汇率', '2026-12-23 Valet 仅供参考']
  );
  assert.deepEqual(
    missingReasonText({
      currency: 'CAD', code: 'FX_RATE_MISSING', requiredDate: '2026-12-24',
      referenceQuote: { date: '2026-12-24', rateToCny: 5.2, source: 'er-api', sourceLabel: 'er-api（备份）', dateBasis: 'sync' }
    }),
    ['缺 2026-12-24 参考汇率', '2026-12-24 er-api（备份） 仅供参考（仅同步日期）']
  );
  assert.deepEqual(
    missingReasonText({ currency: 'HKD', code: 'FX_RATE_MISSING', requiredDate: '2026-12-24', referenceQuote: null }),
    ['缺 2026-12-24 参考汇率']
  );
  // 服务端 missing[] 不产生 FX_RATE_OVERDUE（仅 gaps 使用），不再保留不可达分支
  assert.deepEqual(
    missingReasonText({ currency: 'CAD', code: 'FX_RATE_OVERDUE', requiredDate: '2026-12-24' }),
    []
  );
});

test('rateStatusText：采用报价、有效沿用、缺项与参考报价在最新视图与日历视图共用同一文案', async () => {
  const { rateStatusText } = await import('../src/utils/householdDisplay.js');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'current', rateDate: '2026-12-25' }), '同日报价');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'carried', rateDate: '2026-12-24' }), '有效沿用 2026-12-24 报价');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'overdue', requiredDate: '2026-12-24' }), '缺 2026-12-24 报价');
  assert.equal(rateStatusText({
    currency: 'CAD', rateStatus: 'overdue', requiredDate: '2026-12-24',
    referenceQuote: { date: '2026-12-23', rateToCny: 5.25, source: 'valet', sourceLabel: 'Valet', dateBasis: 'quote' }
  }), '缺 2026-12-24 报价；2026-12-23 Valet 仅供参考');
  assert.equal(rateStatusText({
    currency: 'CAD', rateStatus: 'missing', requiredDate: '2026-12-24',
    referenceQuote: { date: '2026-12-24', rateToCny: 5.2, source: 'er-api', sourceLabel: 'er-api（备份）', dateBasis: 'sync' }
  }), '缺 2026-12-24 报价；2026-12-24 er-api（备份） 仅供参考（仅同步日期）');
  assert.equal(rateStatusText({ currency: 'HKD', rateStatus: 'missing', requiredDate: '2026-12-24' }), '缺 2026-12-24 报价');
  assert.equal(rateStatusText({ currency: 'HKD', rateStatus: 'missing' }), '缺汇率');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'overdue', lastRate: { date: '2026-12-23', source: 'valet' } }),
    '汇率应到未到；2026-12-23 Valet 仅供参考');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'unconfirmed', rateDate: '2026-10-09' }), '沿用 2026-10-09 报价');
  assert.equal(rateStatusText({ currency: 'CNY', rateStatus: 'current' }), '—');
});

test('referenceQuoteText：仅供参考的最近报价（含来源、汇率与同步日期说明）', async () => {
  const { referenceQuoteText } = await import('../src/utils/householdDisplay.js');
  assert.equal(referenceQuoteText(null), '—');
  assert.equal(
    referenceQuoteText({ date: '2026-12-23', rateToCny: 5.25, source: 'valet', sourceLabel: 'Valet', dateBasis: 'quote' }),
    '2026-12-23 Valet 5.25'
  );
  assert.equal(
    referenceQuoteText({ date: '2026-12-24', rateToCny: 5.2, source: 'er-api', sourceLabel: 'er-api（备份）', dateBasis: 'sync' }),
    '2026-12-24 er-api（备份） 5.2（仅同步日期）'
  );
});

test('fxRateBasisLines：家庭总览列出采用报价、实际报价日、来源与状态（AC-01/02/03）', async () => {
  const { fxRateBasisLines } = await import('../src/utils/householdDisplay.js');
  const current = {
    currency: 'CAD', date: '2026-12-25', rateToCny: 5.2, source: 'er-api',
    rateStatus: 'current', requiredDate: '2026-12-25', referenceQuote: null, rateDirection: 'toCny'
  };
  assert.deepEqual(fxRateBasisLines({ CNY: {}, CAD: current }), [{
    currency: 'CAD',
    status: '同日报价',
    text: 'CAD：1 CAD = 5.2 CNY · 实际报价日 2026-12-25 · 来源 er-api（备份源） · 同日报价'
  }]);

  const carried = {
    currency: 'CAD', date: '2026-12-24', rateToCny: 5.25, source: 'valet',
    rateStatus: 'carried', requiredDate: '2026-12-25', referenceQuote: null, rateDirection: 'toCny'
  };
  assert.deepEqual(fxRateBasisLines({ CAD: carried, USD: { ...current, currency: 'USD', date: '2026-12-24', rateToCny: 7.1, source: 'valet' } }).map(line => line.text), [
    'USD：1 USD = 7.1 CNY · 实际报价日 2026-12-24 · 来源 Valet（加拿大央行） · 同日报价',
    'CAD：1 CAD = 5.25 CNY · 实际报价日 2026-12-24 · 来源 Valet（加拿大央行） · 有效沿用 2026-12-24 报价'
  ]);

  const overdue = {
    currency: 'CAD', date: null, rateToCny: null, source: null,
    rateStatus: 'overdue', requiredDate: '2026-12-24',
    referenceQuote: { date: '2026-12-23', rateToCny: 5.25, source: 'valet', sourceLabel: 'Valet', dateBasis: 'quote' },
    rateDirection: 'toCny'
  };
  const overdueOld = {
    ...overdue,
    referenceQuote: { date: '2026-12-18', rateToCny: 5.2, source: 'valet', sourceLabel: 'Valet', dateBasis: 'quote' }
  };
  assert.equal(fxRateBasisLines({ CAD: overdue })[0].text, 'CAD：缺项（缺 2026-12-24 报价；2026-12-23 Valet 仅供参考）');
  assert.equal(fxRateBasisLines({ CAD: overdueOld })[0].text, 'CAD：缺项（缺 2026-12-24 报价；2026-12-18 Valet 仅供参考）');

  const missingSync = {
    currency: 'HKD', date: null, rateToCny: null, source: null,
    rateStatus: 'missing', requiredDate: '2026-12-24',
    referenceQuote: { date: '2026-12-24', rateToCny: 0.92, source: 'er-api', sourceLabel: 'er-api（备份）', dateBasis: 'sync' },
    rateDirection: 'toCny'
  };
  const missingNone = { ...missingSync, currency: 'USD', referenceQuote: null };
  assert.deepEqual(fxRateBasisLines({ HKD: missingSync, USD: missingNone, CNY: { rateStatus: 'current' } }).map(line => line.text), [
    'USD：缺项（缺 2026-12-24 报价）',
    'HKD：缺项（缺 2026-12-24 报价；2026-12-24 er-api（备份） 仅供参考（仅同步日期））'
  ]);
});
