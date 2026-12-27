// #262：操作建议页展示口径（时间、来源、复查状态、比例/金额、原因摘要）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dateTimeParts,
  sourceLabel,
  levelLabel,
  reviewStatus,
  percentText,
  signedDeltaText,
  moneyText,
  reasonSummary,
} from '../src/utils/operationAdviceDisplay.js';

test('时间按记录保存的时区展示日期与时间', () => {
  assert.deepEqual(dateTimeParts('2026-12-27T19:35:00.000Z', 'America/Toronto'), { date: '2026-12-27', time: '14:35' });
  assert.deepEqual(dateTimeParts('2026-12-27T19:35:00.000Z', 'Asia/Shanghai'), { date: '2026-12-28', time: '03:35' });
  assert.deepEqual(dateTimeParts('not-a-date', 'America/Toronto'), { date: '—', time: '—' });
});

test('来源与层级文案', () => {
  assert.equal(sourceLabel('MANUAL'), '手动检查');
  assert.equal(sourceLabel('DAILY'), '日终巡检');
  assert.equal(sourceLabel('OTHER'), 'OTHER');
  assert.equal(levelLabel('asset_class'), '按资产大类');
  assert.equal(levelLabel('asset'), '按单项资产');
  assert.equal(levelLabel(null), '未设置');
});

test('复查状态：已复查带日期，未复查为待复查', () => {
  assert.deepEqual(reviewStatus({ reviewedAt: null, timeZone: 'America/Toronto' }), { key: 'pending', label: '待复查', date: null });
  assert.deepEqual(reviewStatus({ reviewedAt: '2026-12-27T19:35:00.000Z', timeZone: 'America/Toronto' }), { key: 'reviewed', label: '已复查', date: '2026-12-27' });
});

test('比例/偏离/金额缺省显示「—」，偏离带方向与单位', () => {
  assert.equal(percentText(null), '—');
  assert.equal(percentText(45.4545), '45.5%');
  assert.equal(signedDeltaText(null), '—');
  assert.equal(signedDeltaText(6.25), '+6.3 个百分点');
  assert.equal(signedDeltaText(-3.5), '−3.5 个百分点');
  assert.equal(signedDeltaText(0), '0.0 个百分点');
  assert.equal(moneyText(null, 'CAD'), '—');
  assert.equal(moneyText(1234.5, 'CAD'), 'CAD 1,234.50');
});

test('原因摘要优先用服务端摘要，否则回退触发原因或判定', () => {
  const snapshot = { triggers: [{ cause: '股票类 超配 6.0 个百分点，超过 5 个百分点' }], verdict: '存在超阈项目' };
  assert.equal(reasonSummary({ reasonSummary: '股票类超阈', snapshot }), '股票类超阈');
  assert.equal(reasonSummary({ snapshot }), '股票类 超配 6.0 个百分点，超过 5 个百分点');
  assert.equal(reasonSummary({ snapshot: { triggers: [], verdict: '未超阈' } }), '未超阈');
});
