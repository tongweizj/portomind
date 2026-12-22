// #207：账本锁默认等待时间可由 LEDGER_LOCK_WAIT_MS 覆盖（仅供测试缩短 409 用例的等待）；缺省与非法值仍为 3000 ms。
const test = require('node:test');
const assert = require('node:assert/strict');
const { LedgerLease } = require('@portomind/shared/services/transaction/ledgerLease');

function withEnv(value, run) {
  const saved = process.env.LEDGER_LOCK_WAIT_MS;
  if (value === undefined) delete process.env.LEDGER_LOCK_WAIT_MS; else process.env.LEDGER_LOCK_WAIT_MS = value;
  try { return run(); } finally { if (saved === undefined) delete process.env.LEDGER_LOCK_WAIT_MS; else process.env.LEDGER_LOCK_WAIT_MS = saved; }
}

test('缺省（生产默认）仍等待 3000 ms', () => {
  assert.equal(withEnv(undefined, () => new LedgerLease({ kind: 'manual' }).waitMs), 3000);
});

test('LEDGER_LOCK_WAIT_MS 覆盖默认等待，每次创建租约时读取', () => {
  assert.equal(withEnv('150', () => new LedgerLease({ kind: 'manual' }).waitMs), 150);
  assert.equal(withEnv('0', () => new LedgerLease({ kind: 'manual' }).waitMs), 0);
});

test('显式传入的 waitMs 优先于环境变量', () => {
  assert.equal(withEnv('150', () => new LedgerLease({ kind: 'manual', waitMs: 900 }).waitMs), 900);
});

test('非法值（负数、非数字、空串、小数）回落到 3000 ms', () => {
  for (const bad of ['-1', 'abc', '', '1.5', 'Infinity']) {
    assert.equal(withEnv(bad, () => new LedgerLease({ kind: 'manual' }).waitMs), 3000, bad);
  }
});
