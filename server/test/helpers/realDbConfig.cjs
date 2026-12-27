// 真实 MongoDB 测试库的纯配置逻辑（无副作用，可单测）。
// 约束：测试只允许连库名以 `_test` 结尾的库；线上库 `portomind` 永远不可作为目标。
const fs = require('node:fs');
const path = require('node:path');
const { parse } = require('dotenv');

const DEFAULT_TEST_DB = 'portomind_test';
const TEST_DB_SUFFIX = /_test$/;

function dbNameOf(uri) {
  return new URL(uri).pathname.replace(/^\//, '');
}

/** 显式 TEST_MONGO_URI 优先；否则取 server/.env 的 MONGO_URI，库名换成 portomind_test。 */
function resolveTestDbUri({ env = process.env, envFile = path.join(__dirname, '..', '..', '.env') } = {}) {
  let uri = env.TEST_MONGO_URI;
  if (!uri) {
    const base = env.MONGO_URI || (fs.existsSync(envFile) ? parse(fs.readFileSync(envFile)).MONGO_URI : null);
    if (!base) throw new Error('缺少 TEST_MONGO_URI，且 server/.env 没有 MONGO_URI');
    const url = new URL(base);
    url.pathname = `/${DEFAULT_TEST_DB}`;
    uri = url.toString();
  }
  assertTestDb(uri);
  return uri;
}

function assertTestDb(uri) {
  const name = dbNameOf(uri);
  if (!TEST_DB_SUFFIX.test(name)) throw new Error(`拒绝连接非测试库「${name}」：测试库名必须以 _test 结尾`);
}

/** 自己起 mongod / 自己 connect 的测试文件不再叠加连接（它们还会 dropDatabase，绝不能落到共享测试库上）。 */
function managesOwnConnection(source) {
  return /\bstartMongod\s*\(|\bmongoose\.connect\s*\(|\buseMongodApi\s*\(/.test(source);
}

module.exports = { DEFAULT_TEST_DB, resolveTestDbUri, assertTestDb, managesOwnConnection, dbNameOf };
