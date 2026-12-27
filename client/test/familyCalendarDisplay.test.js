import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adjacentDates, amountText, carriedQuotes, dayAmountText, gapImpactText, gapKindText, gapLink, priceStatusText, rateText, readingText, gapKey, hasUnverifiedQuotes, splitGaps
} from '../src/utils/familyCalendarDisplay.js';
import { rateStatusText } from '../src/utils/householdDisplay.js';

test('前后一日跨月跨年；读数为今天（未结束）时没有后一日', () => {
  assert.deepEqual(adjacentDates({ date: '2026-03-01', finished: true }), { previous: '2026-02-28', next: '2026-03-02' });
  assert.deepEqual(adjacentDates({ date: '2025-12-31', finished: false }), { previous: '2025-12-30', next: null });
});

test('缺项金额显示「待核对」，有依据的零显示 0.00', () => {
  assert.equal(amountText(null), '待核对');
  assert.equal(amountText(0), '0.00');
  assert.equal(amountText(-1234.5), '-1,234.50');
});

test('读数说明区分日终与当日尚未结束', () => {
  assert.equal(readingText({ finished: true, timeZone: 'America/Toronto', cutoff: '2026-12-02T05:00:00.000Z' }), '日终读数（America/Toronto）');
  assert.equal(readingText({ finished: false, timeZone: 'America/Toronto', cutoff: '2026-12-15T15:00:00.000Z' }),
    '当日尚未结束，读数截至 10:00（America/Toronto）');
});

test('估值金额：不完整时给出已知部分并标明，完全未知不显示 0', () => {
  assert.equal(dayAmountText({ cnyValue: 115834.4, incomplete: false }), '¥115,834.40');
  assert.equal(dayAmountText({ cnyValue: null, valuedCnyValue: 41548, incomplete: true }), '已知 ¥41,548.00（估值不完整）');
  assert.equal(dayAmountText({ totalCny: 5, incomplete: true }), '已知 ¥5.00（估值不完整）');
  assert.equal(dayAmountText({ cnyValue: null, valuedCnyValue: null, incomplete: true }), '—（估值不完整）');
});

test('价格依据区分沿用与应到未到，并保留原报价日', () => {
  assert.equal(priceStatusText({ priceStatus: 'current' }), '当日收盘');
  assert.equal(priceStatusText({ priceStatus: 'carried', priceDate: '2026-10-09' }), '沿用 2026-10-09 报价');
  assert.equal(priceStatusText({ priceStatus: 'overdue', expectedDate: '2026-10-13', currency: 'CAD', lastQuote: { price: 40, date: '2026-10-09' } }),
    '应到未到（应有 2026-10-13）；最近 40 CAD @ 2026-10-09，未采用');
  assert.equal(priceStatusText({ priceStatus: 'missing' }), '缺报价');
});

test('汇率依据区分同日报价、有效沿用与缺项，并保留所需报价日与仅参考旧报价', () => {
  assert.equal(rateText({ currency: 'USD', rate: 7.12 }), '1 USD = 7.12 CNY');
  assert.equal(rateText({ currency: 'CNY', rate: 1 }), '—');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'current', rateDate: '2026-12-24', rateSource: 'valet' }), '同日报价');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'carried', rateDate: '2026-10-09', rateSource: 'valet' }),
    '有效沿用 2026-10-09 报价');
  assert.equal(rateStatusText({
    currency: 'CAD', rateStatus: 'overdue', requiredDate: '2026-12-24',
    referenceQuote: { date: '2026-12-23', rateToCny: 5.2, source: 'valet', sourceLabel: 'Valet', dateBasis: 'quote' }
  }), '缺 2026-12-24 报价；2026-12-23 Valet 仅供参考');
  assert.equal(rateStatusText({
    currency: 'CAD', rateStatus: 'missing', requiredDate: '2026-12-24',
    referenceQuote: { date: '2026-12-24', rateToCny: 5.2, source: 'er-api', sourceLabel: 'er-api（备份）', dateBasis: 'sync' }
  }), '缺 2026-12-24 报价；2026-12-24 er-api（备份） 仅供参考（仅同步日期）');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'missing', requiredDate: '2026-12-24' }), '缺 2026-12-24 报价');
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'missing' }), '缺汇率');
  assert.equal(rateStatusText({ currency: 'CNY', rateStatus: 'current', rate: 1 }), '—');
  // 计划停发的有效沿用不再出现旧的「是否停发待核实」措辞
  assert.doesNotMatch(rateStatusText({ currency: 'CAD', rateStatus: 'carried', rateDate: '2026-12-24' }), /待核实/);
});

// ── #235 缺项定位 ──

test('缺项类型区分应到未到、缺价与只是提示', () => {
  assert.deepEqual(['PRICE_OVERDUE', 'PRICE_MISSING', 'FX_RATE_OVERDUE', 'PRICE_CALENDAR_UNCONFIRMED'].map(gapKindText),
    ['应到未到', '缺价', '汇率应到未到', '开休市待核对']);
});

test('缺项影响说明账户与币种范围', () => {
  assert.equal(gapImpactText({ impact: 'unit', currency: 'CAD' }), '该账户的 CAD 持仓与现金未计入');
  assert.equal(gapImpactText({ impact: 'account' }), '该账户估值不完整，只计入可核对部分');
  assert.equal(gapImpactText({ impact: 'none', currency: 'USD' }), 'USD 金额照常计入');
  assert.equal(gapImpactText({ impact: 'none' }), '照常计入');
});

test('缺项映射到已有核对入口', () => {
  const link = (fix, isAdmin = true) => gapLink({ accountId: 'a1', fix }, { isAdmin });
  assert.deepEqual(link({ kind: 'price', symbol: 'XIU.TO', date: '2026-10-14' }),
    { to: '/prices/XIU.TO/history?date=2026-10-14', label: '补录 2026-10-14 收盘价' });
  assert.equal(link({ kind: 'price', symbol: 'XIU.TO', date: '2026-10-14' }, false).label, '查看价格历史（补录 2026-10-14 需管理员）');
  assert.deepEqual(link({ kind: 'fx', currency: 'CAD', date: '2026-10-12' }),
    { to: '/family?fxCurrency=CAD&fxDate=2026-10-12', label: '录入 2026-10-12 CAD 汇率' });
  assert.deepEqual(link({ kind: 'calendar', date: '2026-10-14' }),
    { to: '/prices/calendar?year=2026&month=10', label: '核对 2026-10-14 开休市' });
  assert.deepEqual(link({ kind: 'ledger' }), { to: '/brokerage-accounts/a1', label: '到账户账本核对' });
});

test('确定的沿用单独列出（同一标的跨账户只列一次）并保留日期与来源；未能确认的沿用不混在其中', () => {
  const holding = (symbol, priceStatus, priceDate, priceSource = null) => ({ symbol, priceStatus, priceDate, priceSource });
  const rate = (currency, rateStatus, rateDate, rateSource = null) => ({ currency, rateStatus, rateDate, rateSource });
  const valuation = {
    accounts: [
      { holdings: [holding('XIU.TO', 'carried', '2026-10-09', 'HISTORY'), holding('VTI.US', 'current', '2026-10-12')], byCurrency: [rate('CAD', 'carried', '2026-10-09', 'valet'), rate('CNY', 'current', null)] },
      { holdings: [holding('XIU.TO', 'carried', '2026-10-09', 'HISTORY'), holding('AAPL.US', 'awaiting', '2026-10-09')], byCurrency: [rate('USD', 'unconfirmed', '2026-10-09')] }
    ]
  };
  assert.deepEqual(carriedQuotes(valuation), ['XIU.TO 价格 2026-10-09（历史行情）', 'CAD 汇率 2026-10-09（Valet）']);
});

test('提示与缺项分开：照常计入的归提示，并指出是否含未能确认的报价', () => {
  const gaps = [
    { code: 'PRICE_MISSING', impact: 'unit' }, { code: 'PRICE_AWAITING', impact: 'none' },
    { code: 'COST_UNKNOWN', impact: 'none' }, { code: 'LEDGER_UNVERIFIED', impact: 'account' }
  ];
  const { missing, notices } = splitGaps(gaps);
  assert.deepEqual([missing.map(gap => gap.code), notices.map(gap => gap.code)],
    [['PRICE_MISSING', 'LEDGER_UNVERIFIED'], ['PRICE_AWAITING', 'COST_UNKNOWN']]);
  assert.equal(hasUnverifiedQuotes(gaps), true);
  assert.equal(hasUnverifiedQuotes([{ code: 'COST_UNKNOWN', impact: 'none' }]), false);
  assert.deepEqual(['PRICE_AWAITING', 'FX_RATE_UNCONFIRMED', 'SETTLEMENT_UNKNOWN', 'OPENING_SETTLEMENT_UNCONFIRMED', 'COST_UNKNOWN'].map(gapKindText),
    ['新收盘价未到', '汇率沿用待核实', '结算待核对', '期初结算待核对', '成本待核对']);
  assert.equal(rateStatusText({ currency: 'CAD', rateStatus: 'unconfirmed', rateDate: '2026-10-09' }), '沿用 2026-10-09 报价');
});

test('缺项键区分账户、代码、标的与币种', () => {
  assert.notEqual(gapKey({ accountId: 'a', code: 'X', currency: 'CAD' }), gapKey({ accountId: 'b', code: 'X', currency: 'CAD' }));
  assert.equal(gapKey({ code: 'X', symbol: 'XIU.TO' }), ':X:XIU.TO:');
});
