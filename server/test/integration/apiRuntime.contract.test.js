// #162：固定 Express / body-parser 主版本升级前后必须一致的 HTTP 行为。
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.LOG_DIR = '/tmp/portomind-api-runtime-test-logs';

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, authHeaders } = require('../helpers/auth');

let server;
let baseUrl;

test.before(async () => {
  installAdminSession();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  uninstallSessionStub();
  await new Promise((resolve) => server.close(resolve));
});

async function call(method, path, { body, type, headers } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: authHeaders({ ...(type ? { 'content-type': type } : {}), ...headers }),
    body
  });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) };
}

test('没有请求体的写请求按空对象校验，返回 400 而不是 500', async () => {
  for (const [method, path] of [
    ['POST', '/api/alerts/rules'],
    ['PUT', '/api/family/fx/rates/USD'],
    ['PUT', '/api/valuations/SPX/pe']
  ]) {
    const result = await call(method, path);
    assert.equal(result.status, 400, `${method} ${path}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.success, false);
  }
});

test('非 JSON 请求体不被解析，同样按空对象校验', async () => {
  const result = await call('POST', '/api/alerts/rules', {
    body: 'ruleType=price',
    type: 'application/x-www-form-urlencoded'
  });
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.match(result.body.message, /ruleType must be one of/);
});

test('畸形 JSON 返回 400，超过默认 100kb 返回 413，结构不变', async () => {
  const malformed = await call('POST', '/api/alerts/rules', { body: '{"a":', type: 'application/json' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.success, false);
  assert.ok(malformed.body.traceId);

  const oversized = await call('POST', '/api/alerts/rules', {
    body: JSON.stringify({ note: 'x'.repeat(101 * 1024) }),
    type: 'application/json'
  });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.body.success, false);
  assert.ok(oversized.body.traceId);
});

test('带方括号的查询参数仍解析为对象并被校验拒绝', async () => {
  const result = await call('GET', '/api/ops-center/assets?search[a]=1');
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.equal(result.body.success, false);
});

test('未知路由返回统一 404 结构', async () => {
  for (const path of ['/api/nope', '/api/assets/a/b/c', '/nope']) {
    const result = await call('GET', path);
    assert.equal(result.status, 404, path);
    assert.equal(result.body.message, 'API route not found');
  }
});

// #163：Mongoose 9（bson 7）起，12 个字符的字符串不再被当作 ObjectId
test('12 个字符的 id 按无效 id 返回 400，不进入数据库查询', async () => {
  for (const path of ['/api/assets/aaaaaaaaaaaa', '/api/portfolios/aaaaaaaaaaaa']) {
    const result = await call('GET', path);
    assert.equal(result.status, 400, `${path}: ${JSON.stringify(result.body)}`);
  }
});
