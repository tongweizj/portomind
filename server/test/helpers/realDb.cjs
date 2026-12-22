// 真实 MongoDB 测试库预加载：node --test --require ./test/helpers/realDb.cjs <文件...>
// 每个测试文件的子进程连上 *_test 库；连不上则该文件的用例明确失败，而不是挂住。
// 测试前请先用 `npm run test:db:sync`（pretest:db 已自动执行）把线上库镜像到测试库。
// 自带 mongod / 自行 connect 的文件（见 managesOwnConnection）不叠加连接。
const fs = require('node:fs');
const { resolveTestDbUri, managesOwnConnection } = require('./realDbConfig.cjs');

if (process.env.NODE_TEST_CONTEXT) {
  const file = process.argv[1];
  const source = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (!managesOwnConnection(source)) {
    const mongoose = require('mongoose');
    const { before, after } = require('node:test');
    const uri = resolveTestDbUri();
    const connecting = mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
    connecting.catch(() => {}); // 由 before 钩子统一报错
    before(async () => { await connecting; });
    after(async () => { await connecting.catch(() => {}); await mongoose.disconnect(); });
  }
}
