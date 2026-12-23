// #175：哪些流水可补录资金原因。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fundingDraftOf, selectAllFundingIds, takesFundingReason } from '../src/utils/ledgerDisplay.js';

test('待补充或已补录过的流水可补录，其他流水不可', () => {
  assert.equal(takesFundingReason({ fundingReasonStatus: 'unconfirmed' }), true);
  assert.equal(takesFundingReason({ fundingReason: '政府补助' }), true);
  assert.equal(takesFundingReason({ action: 'cash_in' }), false);
});

test('全选只选待补充的行；单笔改写预填旧值，批量提示将覆盖的笔数', () => {
  const rows = [{ _id: 'a', fundingReasonStatus: 'unconfirmed' }, { _id: 'b', fundingReason: '政府补助' }];
  assert.deepEqual(selectAllFundingIds(rows), ['a']);
  assert.deepEqual(fundingDraftOf([rows[1]]), { initial: '政府补助', overwritten: 1 });
  assert.deepEqual(fundingDraftOf(rows), { initial: '', overwritten: 1 });
});
