// #207：把账本锁等待缩短到 150 ms，仅用于「账户被占用返回 409」类用例（默认 3000 ms 会让每条白等 3 秒）。
// 用例结束自动还原；默认值本身由 ledgerLockWait.test.js 与各文件里保留的一条默认等待用例覆盖。
function shortLockWait(t, ms = 150) {
  const saved = process.env.LEDGER_LOCK_WAIT_MS;
  process.env.LEDGER_LOCK_WAIT_MS = String(ms);
  t.after(() => {
    if (saved === undefined) delete process.env.LEDGER_LOCK_WAIT_MS; else process.env.LEDGER_LOCK_WAIT_MS = saved;
  });
}

module.exports = { shortLockWait };
