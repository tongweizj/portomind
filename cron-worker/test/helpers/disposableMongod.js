"use strict";
// 一次性本地 mongod：独立临时目录 + 随机端口，测试结束即删。本机无 mongod 时返回 null，由用例跳过。
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const BINARY = process.env.MONGOD_BIN || 'mongod';
const available = spawnSync(BINARY, ['--version'], { stdio: 'ignore' }).status === 0;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** 返回 { uri, stop() }；uri 指向空库。mongoose 由调用方连接（各 workspace 自带解析）。 */
async function startMongod() {
  if (!available) return null;
  const dbpath = fs.mkdtempSync(path.join(os.tmpdir(), 'portomind-mongod-'));
  const port = await freePort();
  const child = spawn(BINARY, ['--dbpath', dbpath, '--port', String(port), '--bind_ip', '127.0.0.1', '--nounixsocket'],
    { stdio: 'ignore' });
  return {
    uri: `mongodb://127.0.0.1:${port}/portomind_test`,
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve));
        child.kill('SIGTERM');
        await exited;
      }
      fs.rmSync(dbpath, { recursive: true, force: true });
    }
  };
}

module.exports = { startMongod, available };
