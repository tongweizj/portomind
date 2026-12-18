// #162：环境加载保持静默（dotenv 17+ 默认打印「injected env」提示），CLI 输出不变。
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('加载 cron-worker 环境文件不向 stdout / stderr 写任何内容', () => {
  const loader = path.join(__dirname, '../src/config/env.js');
  const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(loader)})`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});
