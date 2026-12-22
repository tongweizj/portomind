// server/test/integration/queryString.validation.test.js
//
// #167：查询参数只接受字符串。extended 解析器会把 `a[b]=1` 解析为对象、`a=1&a=2` 解析为数组，
// 协议层统一拒绝（400 INVALID_QUERY_PARAM），不依赖各控制器逐个校验；认证闸门仍在其前。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const os = require('os');

process.env.LOG_DIR = path.join(os.tmpdir(), 'portomind-query-string-logs');

const app = require('../../app');
const { installAdminSession, uninstallSessionStub, setSessionUser, ADMIN_USER, cookieHeader } = require('../helpers/auth');

let server;
let baseUrl;

test.before(async () => {
  installAdminSession();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  uninstallSessionStub();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

test.afterEach(() => setSessionUser(ADMIN_USER));

async function get(pathname, { authenticated = true } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, { headers: authenticated ? { cookie: cookieHeader() } : {} });
  return { status: response.status, body: await response.json() };
}

// 覆盖多个业务路由：这些接口的控制器都读取 req.query。
const LIST_PATHS = [
  '/api/transactions',
  '/api/portfolios',
  '/api/source-accounts',
  '/api/assets',
  '/api/prices',
  '/api/alerts/rules',
  '/api/ops-center/assets',
  '/api/logs/tasks'
];

test('对象形式的查询参数（a[b]=1）被拒绝为 400', async () => {
  for (const base of LIST_PATHS) {
    const { status, body } = await get(`${base}?symbol[x]=1`);
    assert.equal(status, 400, `${base} 应拒绝对象参数`);
    assert.equal(body.code, 'INVALID_QUERY_PARAM');
    assert.deepEqual(body.details, { params: ['symbol'] });
  }
});

test('数组形式的查询参数（重复键与 a[]=）被拒绝为 400', async () => {
  for (const query of ['status=a&status=b', 'status[]=a', 'page=1&page=2']) {
    const { status, body } = await get(`/api/transactions?${query}`);
    assert.equal(status, 400, query);
    assert.equal(body.code, 'INVALID_QUERY_PARAM');
  }
});

test('普通字符串参数不受影响；认证闸门仍在类型校验之前', async () => {
  const ok = await get('/api/no-such-route?plain=1&other=text');
  assert.equal(ok.status, 404, '字符串参数放行，由路由自行决定');
  const anonymous = await get('/api/transactions?symbol[x]=1', { authenticated: false });
  assert.equal(anonymous.status, 401, '未登录先被认证闸门拒绝');
});
