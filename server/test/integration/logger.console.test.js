// server/test/integration/logger.console.test.js
//
// #166：控制台输出与文件输出使用同一套脱敏规则。
// 控制台 transport 的 format 会重新渲染 info[MESSAGE]，不会沿用文件格式已脱敏的结果；
// 主 transport、exceptionHandlers、rejectionHandlers 三处控制台输出都必须在渲染前脱敏。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LEVEL, MESSAGE } = require('triple-beam');

const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'portomind-logger-console-'));
process.env.LOG_DIR = LOG_DIR;
process.env.LOG_LEVEL = 'info';
const { logger } = require('@portomind/shared/config/logger');
const winston = require('winston');

const SECRET = 'p166-never-print-this';
const sensitive = () => ({ password: SECRET, nested: { token: SECRET, apiKey: SECRET }, url: `/x?token=${SECRET}`, safe: 'visible-value' });
const consoleTransportsOf = (streams) => [...streams.values()].map(stream => stream.transport).filter(item => item instanceof winston.transports.Console);

test.after(() => {
  logger.close();
  fs.rmSync(LOG_DIR, { recursive: true, force: true });
});

test('主控制台输出：结构化字段里的敏感信息被脱敏，普通字段原样保留', async () => {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => { chunks.push(String(chunk)); const done = rest.find(item => typeof item === 'function'); if (done) done(); return true; };
  try {
    logger.info('LOGIN_ATTEMPT', sensitive());
    await new Promise(resolve => setTimeout(resolve, 100));
  } finally {
    process.stdout.write = original;
  }
  const output = chunks.join('');
  assert.match(output, /LOGIN_ATTEMPT/, '控制台确实输出了这条日志');
  assert.doesNotMatch(output, new RegExp(SECRET), '敏感值不得出现在控制台输出');
  assert.match(output, /\[REDACTED\]/);
  assert.match(output, /visible-value/);
});

test('exceptionHandlers 与 rejectionHandlers 的控制台输出同样脱敏', () => {
  const handlers = [
    ...consoleTransportsOf(logger.exceptions.handlers),
    ...consoleTransportsOf(logger.rejections.handlers)
  ];
  assert.equal(handlers.length, 2, '异常与拒绝各有一个控制台 transport');
  for (const transport of handlers) {
    const info = transform(transport, { level: 'error', message: 'UNCAUGHT', ...sensitive() });
    assert.doesNotMatch(info[MESSAGE], new RegExp(SECRET));
    assert.match(info[MESSAGE], /\[REDACTED\]/);
    assert.match(info[MESSAGE], /visible-value/);
  }
});

function transform(transport, fields) {
  return transport.format.transform({ ...fields, [LEVEL]: fields.level }, transport.format.options);
}
