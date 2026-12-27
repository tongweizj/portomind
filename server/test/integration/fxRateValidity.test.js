// server/test/integration/fxRateValidity.test.js
// #254（Spec #253 AC-01~03）：统一参考汇率有效性判断的纯函数单元测试。
// 覆盖 evaluateFxRateValidity / latestDuePublishDate 的 current / carried / overdue / missing 规则、
// 来源优先级、未来报价与仅同步日期记录；持久层集成（真实 MongoDB 读写）见 fxRateValidity.api.test.js 等 *.api.test.js。
process.env.LOG_DIR = '/tmp/portomind-fx-validity-test-logs';
process.env.SCHEDULER_TIMEZONE = 'America/Toronto';
process.env.MARKET_TIMEZONE = 'America/Toronto';

const test = require('node:test');
const assert = require('node:assert/strict');

const { evaluateFxRateValidity, latestDuePublishDate } = require('@portomind/shared/services/fxRateValidity');

const at = iso => new Date(iso);
const quote = (currency, date, source, rateToCny, extra = {}) => ({
  currency, date, source, rateToCny, dateBasis: 'quote', ...extra
});
const syncQuote = (currency, date, source, rateToCny) => ({
  currency, date, source, rateToCny, dateBasis: 'sync'
});

// 样本时点：多伦多 2026-12-24 / 12-25 当地 18:45（EST = UTC-5）
const AC_QUERY_1224 = at('2026-12-24T23:45:00.000Z');
const AC_QUERY_1225 = at('2026-12-25T23:45:00.000Z');
// 截止前后：多伦多 12-24 15:00 / 16:31
const BEFORE_DEADLINE_1224 = at('2026-12-24T20:00:00.000Z');
const AFTER_DEADLINE_1224 = at('2026-12-24T21:31:00.000Z');
// 日终：12-23 / 12-24 / 12-25 家庭时区日界之后（EST UTC-5）
const END_OF_1223 = at('2026-12-24T05:00:00.000Z');
const END_OF_1224 = at('2026-12-25T05:00:00.000Z');
const END_OF_1225 = at('2026-12-26T05:00:00.000Z');

const evaluate = (quotes, requiredDate, cutoff) => evaluateFxRateValidity({ quotes, requiredDate, cutoff });
const summary = ({ status, quote: picked, requiredDate, referenceQuote }) => ({
  status,
  date: picked?.date ?? null,
  rateToCny: picked?.rateToCny ?? null,
  source: picked?.source ?? null,
  requiredDate,
  referenceQuote: referenceQuote
    ? [referenceQuote.date, referenceQuote.rateToCny, referenceQuote.source, referenceQuote.dateBasis]
    : null
});

// ─────────────── 发布日历与截止点 ───────────────

test('latestDuePublishDate：工作日 16:30 多伦多截止点前取前一发布日，截止点及之后取当日', () => {
  assert.equal(latestDuePublishDate('2026-12-24', at('2026-12-24T21:29:59.000Z')), '2026-12-23');
  assert.equal(latestDuePublishDate('2026-12-24', at('2026-12-24T21:30:00.000Z')), '2026-12-24');
  assert.equal(latestDuePublishDate('2026-12-24', at('2026-12-24T21:31:00.000Z')), '2026-12-24');
  // 周一中午（多伦多 12-14 12:00）尚未到 16:30，最近发布日为周五 12-11
  assert.equal(latestDuePublishDate('2026-12-14', at('2026-12-14T17:00:00.000Z')), '2026-12-11');
});

test('latestDuePublishDate：周末与 Valet 假日回退到最近发布日，超长回溯无结果返回 null', () => {
  assert.equal(latestDuePublishDate('2026-12-20', at('2026-12-20T23:00:00.000Z')), '2026-12-18'); // 周日
  assert.equal(latestDuePublishDate('2026-12-25', at('2026-12-25T23:45:00.000Z')), '2026-12-24'); // 圣诞
  assert.equal(latestDuePublishDate('2026-10-12', at('2026-10-12T22:00:00.000Z')), '2026-10-09'); // 感恩节
  assert.equal(latestDuePublishDate('2027-01-01', at('2025-01-01T00:00:00.000Z')), null);
});

// ─────────────── Spec AC-01 ~ AC-03（查询时点与日终同一规则） ───────────────

test('AC-01 查询时点（12-25 计划停发）：先采用同日 er-api，移除后沿用 12-24 Valet 并保留原报价日', () => {
  const base = [quote('CAD', '2026-12-24', 'valet', 5.25)];
  const withBackup = [...base, quote('CAD', '2026-12-25', 'er-api', 5.2)];
  assert.deepEqual(summary(evaluate(withBackup, '2026-12-25', AC_QUERY_1225)), {
    status: 'current', date: '2026-12-25', rateToCny: 5.2, source: 'er-api',
    requiredDate: '2026-12-25', referenceQuote: null
  });

  assert.deepEqual(summary(evaluate(base, '2026-12-25', AC_QUERY_1225)), {
    status: 'carried', date: '2026-12-24', rateToCny: 5.25, source: 'valet',
    requiredDate: '2026-12-25', referenceQuote: null
  });

  const usd = evaluate([quote('USD', '2026-12-25', 'valet', 7.1)], '2026-12-25', AC_QUERY_1225);
  assert.deepEqual([usd.status, usd.quote.rateToCny, usd.requiredDate], ['current', 7.1, '2026-12-25']);
});

test('AC-02 查询时点（12-24 应发未到且无有效备份）：不采用 12-23，暴露缺项日与仅供参考的报价', () => {
  const result = evaluate([quote('CAD', '2026-12-23', 'valet', 5.25)], '2026-12-24', AC_QUERY_1224);
  assert.deepEqual(summary(result), {
    status: 'overdue', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24',
    referenceQuote: ['2026-12-23', 5.25, 'valet', 'quote']
  });
  assert.equal(result.quote, null);
});

test('AC-03 查询时点（12-24 只有 12-18 过期报价）：旧报价仅供核对，折算排除', () => {
  const result = evaluate([quote('CAD', '2026-12-18', 'valet', 5.2)], '2026-12-24', AC_QUERY_1224);
  assert.deepEqual(summary(result), {
    status: 'overdue', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24',
    referenceQuote: ['2026-12-18', 5.2, 'valet', 'quote']
  });
});

test('AC-01 日终（12-25 计划停发）：同日 er-api 当前，移除后有效沿用 12-24 Valet 并标明沿用', () => {
  const base = [quote('CAD', '2026-12-24', 'valet', 5.25)];
  const current = evaluate([...base, quote('CAD', '2026-12-25', 'er-api', 5.2)], '2026-12-25', END_OF_1225);
  assert.deepEqual(summary(current), {
    status: 'current', date: '2026-12-25', rateToCny: 5.2, source: 'er-api',
    requiredDate: '2026-12-25', referenceQuote: null
  });
  const carried = evaluate(base, '2026-12-25', END_OF_1225);
  assert.deepEqual(summary(carried), {
    status: 'carried', date: '2026-12-24', rateToCny: 5.25, source: 'valet',
    requiredDate: '2026-12-25', referenceQuote: null
  });
});

test('AC-02 日终（12-24 应发未到）：不采用 12-23，requiredDate 与 referenceQuote 分开', () => {
  const result = evaluate([quote('CAD', '2026-12-23', 'valet', 5.25)], '2026-12-24', END_OF_1224);
  assert.deepEqual(summary(result), {
    status: 'overdue', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24',
    referenceQuote: ['2026-12-23', 5.25, 'valet', 'quote']
  });
});

test('AC-03 日终（12-24 只有 12-18 过期报价）：排除折算，保留报价日与来源供核对', () => {
  const result = evaluate([quote('CAD', '2026-12-18', 'valet', 5.2)], '2026-12-24', END_OF_1224);
  assert.deepEqual(summary(result), {
    status: 'overdue', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24',
    referenceQuote: ['2026-12-18', 5.2, 'valet', 'quote']
  });
});

// ─────────────── 来源优先级、截止点、未来报价与同步日期记录 ───────────────

test('正常发布日：同日 Valet > er-api > H.10 > 人工，均可用时维持现有优先级', () => {
  const all = [
    quote('CAD', '2026-12-24', 'valet', 5.3),
    quote('CAD', '2026-12-24', 'er-api', 5.2),
    quote('CAD', '2026-12-24', 'h10', 5.1),
    quote('CAD', '2026-12-24', 'manual', 5.0)
  ];
  const order = ['valet', 'er-api', 'h10', 'manual'];
  for (const [index, expected] of order.entries()) {
    const result = evaluate(all.slice(index), '2026-12-24', AC_QUERY_1224);
    assert.deepEqual([result.status, result.quote.source, result.quote.rateToCny], ['current', expected, all[index].rateToCny]);
  }
});

test('发布截止 16:30 多伦多：此前沿用 12-23 有效，此后未到价按应到未到排除', () => {
  const quotes = [quote('CAD', '2026-12-23', 'valet', 5.25)];
  const before = evaluate(quotes, '2026-12-24', BEFORE_DEADLINE_1224);
  assert.deepEqual(summary(before), {
    status: 'carried', date: '2026-12-23', rateToCny: 5.25, source: 'valet',
    requiredDate: '2026-12-24', referenceQuote: null
  });
  const after = evaluate(quotes, '2026-12-24', AFTER_DEADLINE_1224);
  assert.deepEqual(summary(after), {
    status: 'overdue', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24',
    referenceQuote: ['2026-12-23', 5.25, 'valet', 'quote']
  });
});

test('估值日之后的报价不参与：12-24 查询看不到 12-25 报价（含作为参考）', () => {
  const quotes = [quote('CAD', '2026-12-23', 'valet', 5.25), quote('CAD', '2026-12-25', 'valet', 9.99)];
  const result = evaluate(quotes, '2026-12-24', AC_QUERY_1224);
  assert.deepEqual(summary(result), {
    status: 'overdue', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24',
    referenceQuote: ['2026-12-23', 5.25, 'valet', 'quote']
  });
  // 只有未来报价时不充任同日或参考报价
  const onlyFuture = evaluate([quote('CAD', '2026-12-25', 'valet', 9.99)], '2026-12-24', AC_QUERY_1224);
  assert.deepEqual(summary(onlyFuture), {
    status: 'missing', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24', referenceQuote: null
  });
  // 系列模式：候选日之后的报价不参与
  const series = evaluate([
    quote('CAD', '2026-12-24', 'valet', 5.25), quote('CAD', '2026-12-26', 'valet', 9.99)
  ], '2026-12-25', END_OF_1225);
  assert.deepEqual(summary(series), {
    status: 'carried', date: '2026-12-24', rateToCny: 5.25, source: 'valet',
    requiredDate: '2026-12-25', referenceQuote: null
  });
});

test('仅有同步日期旧记录不能充当同日或沿用报价，只作 referenceQuote 且明确 dateBasis=sync', () => {
  const result = evaluate([syncQuote('CAD', '2026-12-24', 'er-api', 5.2)], '2026-12-24', AC_QUERY_1224);
  assert.deepEqual(summary(result), {
    status: 'missing', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24',
    referenceQuote: ['2026-12-24', 5.2, 'er-api', 'sync']
  });
});

test('计划停发日不能让已因错过发布日而失效的报价复活', () => {
  const result = evaluate([quote('CAD', '2026-12-23', 'valet', 5.25)], '2026-12-25', AC_QUERY_1225);
  assert.deepEqual(summary(result), {
    status: 'overdue', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24',
    referenceQuote: ['2026-12-23', 5.25, 'valet', 'quote']
  });
});

test('日终计划停发不让已失效报价复活；12-25 沿用 12-24，若 12-24 缺报则 12-23 过期', () => {
  const carried = evaluate([quote('CAD', '2026-12-23', 'valet', 5.25), quote('CAD', '2026-12-24', 'valet', 5.3)],
    '2026-12-25', END_OF_1225);
  assert.deepEqual(summary(carried), {
    status: 'carried', date: '2026-12-24', rateToCny: 5.3, source: 'valet',
    requiredDate: '2026-12-25', referenceQuote: null
  });
  const overdue = evaluate([quote('CAD', '2026-12-23', 'valet', 5.25)], '2026-12-25', END_OF_1225);
  assert.deepEqual(summary(overdue), {
    status: 'overdue', date: null, rateToCny: null, source: null, requiredDate: '2026-12-24',
    referenceQuote: ['2026-12-23', 5.25, 'valet', 'quote']
  });
});

test('周末沿用最近发布日有效报价，requiredDate 仍为估值日', () => {
  const result = evaluate([quote('CAD', '2026-12-18', 'valet', 5.2)], '2026-12-20', at('2026-12-21T05:00:00.000Z'));
  assert.deepEqual(summary(result), {
    status: 'carried', date: '2026-12-18', rateToCny: 5.2, source: 'valet',
    requiredDate: '2026-12-20', referenceQuote: null
  });
});

// ─────────────── S1：missing.requiredDate 统一为最近已到截止点的发布日 ───────────────

test('S1 工作日 16:30 前 / 假日：无任何记录与仅有同步日期记录得到同一 missing.requiredDate', () => {
  // 12-24 多伦多 15:00（截止前）查无记录 / 仅同步记录，与 12-23 日终（已过截止点）同口径：最近发布日 12-23
  const beforeCases = [
    evaluate([], '2026-12-24', BEFORE_DEADLINE_1224),
    evaluate([syncQuote('CAD', '2026-12-24', 'er-api', 5.2)], '2026-12-24', BEFORE_DEADLINE_1224),
    evaluate([], '2026-12-23', END_OF_1223),
    evaluate([syncQuote('CAD', '2026-12-23', 'er-api', 5.2)], '2026-12-23', END_OF_1223)
  ];
  for (const result of beforeCases) {
    assert.equal(result.status, 'missing');
    assert.equal(result.requiredDate, '2026-12-23');
  }

  // 12-24 截止后（查询与日终）：最近发布日为 12-24
  const afterCases = [
    evaluate([], '2026-12-24', AFTER_DEADLINE_1224),
    evaluate([syncQuote('CAD', '2026-12-24', 'er-api', 5.2)], '2026-12-24', AFTER_DEADLINE_1224),
    evaluate([], '2026-12-24', END_OF_1224),
    evaluate([syncQuote('CAD', '2026-12-24', 'er-api', 5.2)], '2026-12-24', END_OF_1224)
  ];
  for (const result of afterCases) {
    assert.equal(result.status, 'missing');
    assert.equal(result.requiredDate, '2026-12-24');
  }

  // 12-25 圣诞 18:45 与 12-25 日终（已结束日按日界）：最近已到截止点的发布日均为 12-24
  for (const cutoff of [AC_QUERY_1225, END_OF_1225]) {
    for (const quotes of [[], [syncQuote('CAD', '2026-12-25', 'er-api', 5.2)]]) {
      const result = evaluate(quotes, '2026-12-25', cutoff);
      assert.equal(result.status, 'missing');
      assert.equal(result.requiredDate, '2026-12-24');
    }
  }

  // 无任何记录时 referenceQuote 为空；仅有同步记录时只作参考
  assert.equal(evaluate([], '2026-12-25', AC_QUERY_1225).referenceQuote, null);
  assert.equal(evaluate([syncQuote('CAD', '2026-12-25', 'er-api', 5.2)], '2026-12-25', AC_QUERY_1225).referenceQuote.dateBasis, 'sync');
});

test('S1 missing.requiredDate 在 16:30 后与仅同步记录/过期报价的应发日一致，且 fallback 估值日', () => {
  assert.equal(evaluate([], '2026-12-24', AC_QUERY_1224).requiredDate, '2026-12-24');
  assert.equal(evaluate([syncQuote('CAD', '2026-12-24', 'er-api', 5.2)], '2026-12-24', AC_QUERY_1224).requiredDate, '2026-12-24');
  // 无可用发布日时回退估值日
  assert.equal(evaluate([], '2027-01-01', at('2025-01-01T00:00:00.000Z')).requiredDate, '2027-01-01');
});

test('Date 对象形式的报价日期与估值日同样被规范化', () => {
  const result = evaluate([
    { ...quote('CAD', '2026-12-24', 'valet', 5.25), date: new Date('2026-12-24T00:00:00.000Z') }
  ], new Date('2026-12-24T00:00:00.000Z'), AC_QUERY_1224);
  assert.deepEqual([result.status, result.quote.date, result.requiredDate], ['current', '2026-12-24', '2026-12-24']);
});
