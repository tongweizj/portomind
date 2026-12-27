// 真实测试库辅助的守卫：只允许 *_test 库，线上库与其他库名一律拒绝。
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveTestDbUri, assertTestDb, managesOwnConnection, dbNameOf } = require('../helpers/realDbConfig.cjs');

const BASE = 'mongodb://user:pw@db.example:27017/portomind_dev?authSource=admin';

test('未显式给出时，由 MONGO_URI 派生 portomind_test，保留主机与参数', () => {
  const uri = resolveTestDbUri({ env: { MONGO_URI: BASE }, envFile: '/nonexistent' });
  assert.equal(dbNameOf(uri), 'portomind_test');
  assert.match(uri, /db\.example:27017/);
  assert.match(uri, /authSource=admin/);
});

test('TEST_MONGO_URI 优先，且同样必须是 _test 库', () => {
  assert.equal(dbNameOf(resolveTestDbUri({ env: { TEST_MONGO_URI: 'mongodb://h/other_test', MONGO_URI: BASE } })), 'other_test');
  assert.throws(() => resolveTestDbUri({ env: { TEST_MONGO_URI: 'mongodb://h/portomind' } }), /必须以 _test 结尾/);
});

test('线上库、开发库、无库名都被拒绝', () => {
  for (const name of ['portomind', 'portomind_dev', 'portomind_e2e', '']) {
    assert.throws(() => assertTestDb(`mongodb://h/${name}`), /拒绝连接非测试库/, name);
  }
});

test('没有任何连接串来源时明确报错而不是回退到默认库', () => {
  assert.throws(() => resolveTestDbUri({ env: {}, envFile: '/nonexistent' }), /缺少 TEST_MONGO_URI/);
});

test('自带 mongod 或自行 connect 的文件被识别，不叠加连接', () => {
  assert.equal(managesOwnConnection('mongod = await startMongod();'), true);
  assert.equal(managesOwnConnection('await mongoose.connect(uri)'), true);
  assert.equal(managesOwnConnection('const api = useMongodApi({ before, after });'), true);
  assert.equal(managesOwnConnection("t.mock.method(Price, 'findOne', () => null)"), false);
});
