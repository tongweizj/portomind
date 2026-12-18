// #162：API 进程启动失败必须如实报告（Express 5 把监听错误交给 app.listen 回调）。
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

process.env.LOG_DIR = '/tmp/portomind-server-startup-test-logs';

const db = require('@portomind/shared/models');
const userService = require('@portomind/shared/services/user.service');
const { startServer } = require('../../server');

test('端口被占用时 startServer 拒绝，而不是当作启动成功', async (t) => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));

  t.mock.method(db.mongoose, 'connect', async () => {});
  t.mock.method(userService, 'ensureDefaultAdmin', async () => {});
  process.env.PORT = String(blocker.address().port);
  process.env.MONGO_URI = 'mongodb://stubbed.invalid/test';

  await assert.rejects(startServer(), { code: 'EADDRINUSE' });
});

test('启动失败时断开连接出错，不得掩盖原始 SERVER_START_FAILED', async (t) => {
  const { reportStartFailure } = require('../../server');
  const { logger } = require('@portomind/shared/config/logger');
  const logged = [];
  t.mock.method(logger, 'error', (event, meta) => { logged.push([event, meta]); });
  t.mock.method(db.mongoose, 'disconnect', async () => { throw new Error('disconnect boom'); });
  const previousExitCode = process.exitCode;
  t.after(() => { process.exitCode = previousExitCode; });

  await assert.doesNotReject(reportStartFailure(new Error('original failure')));

  assert.equal(logged[0][0], 'SERVER_START_FAILED');
  assert.equal(logged[0][1].message, 'original failure');
  assert.equal(process.exitCode, 1);
});
