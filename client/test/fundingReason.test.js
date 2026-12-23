// #175：哪些流水可补录资金原因。
import test from 'node:test';
import assert from 'node:assert/strict';
import { takesFundingReason } from '../src/utils/ledgerDisplay.js';

test('待补充或已补录过的流水可补录，其他流水不可', () => {
  assert.equal(takesFundingReason({ fundingReasonStatus: 'unconfirmed' }), true);
  assert.equal(takesFundingReason({ fundingReason: '政府补助' }), true);
  assert.equal(takesFundingReason({ action: 'cash_in' }), false);
});
