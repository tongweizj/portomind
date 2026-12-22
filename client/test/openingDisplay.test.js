// #196 结单期初表单转换：留空不补 0
import test from 'node:test';
import assert from 'node:assert/strict';
import { correctionPayload, costBasisText, coverageSummary, isCorrectionDraftStale, openCorrectionDraft, openingFormToPayload, openingToForm } from '../src/utils/openingDisplay.js';

test('openingFormToPayload：留空的份额、成本、现金金额省略，不补 0；空行丢弃', () => {
  const payload = openingFormToPayload({
    statementDate: '2021-11-30', accountNumber: ' 90000001 ', documentLabel: '2021-11 月结单', note: '',
    positions: [
      { symbol: 'SYNU.US', quantity: '10', costAmount: '', costCurrency: 'CAD' },
      { symbol: 'SYNQ.TO', quantity: '', costAmount: '0', costCurrency: '' },
      { symbol: '  ', quantity: '5' },
    ],
    cash: [{ currency: 'CAD', amount: '' }, { currency: 'USD', amount: '12.5' }, { currency: '', amount: '1' }],
    positionsComplete: true, cashComplete: false,
  });
  assert.deepEqual(payload, {
    statementDate: '2021-11-30',
    evidence: { accountNumber: '90000001', documentLabel: '2021-11 月结单' },
    positions: [{ symbol: 'SYNU.US', quantity: 10, cost: { currency: 'CAD' } }, { symbol: 'SYNQ.TO', cost: { amount: 0 } }],
    positionsComplete: true,
    cash: [{ currency: 'CAD' }, { currency: 'USD', amount: 12.5 }],
    cashComplete: false,
  });
});

test('openingToForm 往返；成本口径与覆盖文案', () => {
  const opening = { statementDate: '2021-11-30', evidence: { documentLabel: 'X' }, positionsComplete: true, cashComplete: false,
    positions: [{ symbol: 'A', currency: 'USD', quantity: 3, cost: { amount: null, currency: 'CAD' } }], cash: [{ currency: 'CAD', amount: null }],
    coverage: { positions: 'complete', cash: 'partial', missing: [{}, {}] } };
  const form = openingToForm(opening);
  assert.deepEqual(form.positions, [{ symbol: 'A', quantity: '3', costAmount: '', costCurrency: 'CAD' }]);
  assert.deepEqual(openingFormToPayload(form).positions, [{ symbol: 'A', quantity: 3, cost: { currency: 'CAD' } }]);
  assert.equal(costBasisText('other_currency'), '折算账面成本（非资产币种）');
  assert.equal(costBasisText(null), '成本缺失');
  assert.equal(coverageSummary(opening), '持仓完整 · 现金部分 · 缺项 2 条');
});

// #219：两窗口更正——窗口 A 从第 1 版打开，后台刷新到第 2 版后，旧草稿不得带第 2 版的 baseRevision 提交
test('更正草稿绑定打开时的 baseRevision，查询刷新到新版本后草稿过期且仍带旧版本', () => {
  const v1 = { revision: 1, statementDate: '2021-11-30', evidence: {}, positions: [], cash: [{ currency: 'USD', amount: 100 }] };
  const v2 = { ...v1, revision: 2, cash: [{ currency: 'USD', amount: 900 }] };
  const draft = openCorrectionDraft(v1);
  assert.equal(draft.baseRevision, 1);
  assert.equal(isCorrectionDraftStale(draft, v1), false);
  assert.equal(isCorrectionDraftStale(draft, v2), true);
  const body = openingFormToPayload(draft.initial);
  const payload = correctionPayload(draft, body, ' 更正 ');
  assert.equal(payload.baseRevision, 1, '不得使用缓存里的第 2 版');
  assert.deepEqual(payload.cash, [{ currency: 'USD', amount: 100 }]);
  assert.equal(payload.reason, '更正');
});

test('重新加载新版本后草稿以第 2 版为基线，可正常保存', () => {
  const v2 = { revision: 2, statementDate: '2021-11-30', evidence: {}, positions: [], cash: [{ currency: 'USD', amount: 900 }] };
  const reloaded = openCorrectionDraft(v2);
  assert.equal(isCorrectionDraftStale(reloaded, v2), false);
  assert.equal(correctionPayload(reloaded, openingFormToPayload(reloaded.initial), '核对').baseRevision, 2);
  assert.equal(reloaded.initial.cash[0].amount, '900');
});
