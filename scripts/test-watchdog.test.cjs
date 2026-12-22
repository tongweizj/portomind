// 看门狗自测：挂住的文件在上限内被整组关闭并记录，正常文件不受影响，记录里的连接串已脱敏。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runWatchdog, redact, parseArgs } = require('./test-watchdog.cjs');

const silent = { write() {} };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function fixtures(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
const read = logPath => fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));

test('挂住的文件：在文件上限内被关闭、子进程已消失、写入 timeout 记录；正常文件通过', async () => {
  const dir = fixtures({
    'ok.test.js': "require('node:test')('ok', () => {});",
    'hang.test.js': `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(path.join(os.tmpdir(), 'watchdog-hang.pid'))}, String(process.pid));
      console.log('connecting mongodb://user:secret@db.example/x');
      require('node:test')('hang', () => new Promise(() => {}));
      setInterval(() => {}, 1000);`
  });
  const logPath = path.join(dir, 'log', 'test-timeouts.jsonl');
  const started = Date.now();
  const summary = await runWatchdog({
    workspace: 'server', cwd: dir, files: [path.join(dir, 'ok.test.js'), path.join(dir, 'hang.test.js')],
    logPath, fileTimeoutMs: 1500, totalTimeoutMs: 20000, testTimeoutMs: 60000, graceMs: 500, concurrency: 2, out: silent
  });
  assert.ok(Date.now() - started < 8000, '不应等到用例级超时');
  assert.deepEqual([summary.passed, summary.failed, summary.timedOut], [1, 0, 1]);

  const hungPid = Number(fs.readFileSync(path.join(os.tmpdir(), 'watchdog-hang.pid'), 'utf8'));
  assert.equal(alive(hungPid), false, '挂住的测试进程已被关闭');

  const [timeout, run] = read(logPath);
  assert.equal(timeout.type, 'timeout');
  assert.equal(timeout.file, 'hang.test.js');
  assert.equal(timeout.reason, 'file-limit');
  assert.equal(timeout.limitMs, 1500);
  assert.ok(timeout.elapsedMs >= 1400);
  assert.ok(['SIGTERM', 'SIGKILL'].includes(timeout.signal));
  assert.match(timeout.outputTail, /connecting mongodb:\/\/\*\*\*@db\.example/);
  assert.ok(!timeout.outputTail.includes('secret'));
  assert.deepEqual([run.type, run.files, run.passed, run.timedOut], ['run', 2, 1, 1]);
});

test('整次运行上限：到点后关闭仍在跑的文件，并且不再启动排队的文件', async () => {
  const hang = "require('node:test')('h', () => new Promise(() => {})); setInterval(() => {}, 1000);";
  const dir = fixtures({ 'a.test.js': hang, 'b.test.js': hang, 'c.test.js': "require('node:test')('c', () => {});" });
  const logPath = path.join(dir, 'log.jsonl');
  const summary = await runWatchdog({
    workspace: 'server', cwd: dir, files: ['a', 'b', 'c'].map(n => path.join(dir, `${n}.test.js`)),
    logPath, fileTimeoutMs: 60000, totalTimeoutMs: 1500, testTimeoutMs: 60000, graceMs: 300, concurrency: 1, out: silent
  });
  assert.equal(summary.timedOut, 1);
  assert.equal(summary.skipped, 2);
  assert.equal(read(logPath)[0].reason, 'total-limit');
});

test('失败的文件按失败统计，不写 timeout 记录', async () => {
  const dir = fixtures({ 'bad.test.js': "require('node:test')('bad', () => { throw new Error('boom'); });" });
  const logPath = path.join(dir, 'log.jsonl');
  const summary = await runWatchdog({ workspace: 'server', cwd: dir, files: [path.join(dir, 'bad.test.js')],
    logPath, fileTimeoutMs: 20000, totalTimeoutMs: 60000, graceMs: 300, concurrency: 1, out: silent });
  assert.deepEqual([summary.failed, summary.timedOut], [1, 0]);
  assert.deepEqual(read(logPath).map(item => item.type), ['run']);
});

test('参数：缺 workspace 或非法数值被拒绝；连接串脱敏', () => {
  assert.throws(() => parseArgs([]), /--workspace/);
  assert.throws(() => parseArgs(['--workspace', 'server', '--file-timeout', '0']), /正数/);
  assert.throws(() => parseArgs(['--workspace', 'server', '--nope']), /未知参数/);
  assert.equal(redact('mongodb://u:p@h/db'), 'mongodb://***@h/db');
});
