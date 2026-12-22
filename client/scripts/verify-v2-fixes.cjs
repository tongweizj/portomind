// client/scripts/verify-v2-fixes.cjs
//
// v2.0.0 修复票 验收脚本：启动 Vite + 本机 Chrome（DevTools 协议，真实时钟：图表事件经
// requestAnimationFrame 节流，--virtual-time-budget 下不可靠），运行
// client/scripts/fixtures/v2fixes-fixture.jsx 的 #219 / #220 / #221 断言。不连真实后端与 MongoDB。
//
// 运行：CHROME_PATH=<chrome 可执行文件> node client/scripts/verify-v2-fixes.cjs

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { resolveChrome, makeChromeProfile } = require('./lib/chrome.cjs');
const { resolveViteBin } = require('./lib/vite.cjs');

const CLIENT_DIR = path.resolve(__dirname, '..');
const FIXTURE_PATH = '/scripts/fixtures/v2fixes-fixture.html';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForUrl(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch { /* Vite 尚未就绪 */ }
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${url}`);
}

// 打开页面并等夹具把结果写进 #results，返回解析后的对象。
async function readResults(chrome, profile, url) {
  const browser = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    `--user-data-dir=${profile.chromeArg || profile.dir}`, '--window-size=1440,900', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const endpoint = await new Promise((resolve, reject) => {
      browser.on('error', reject);
      browser.stderr.on('data', (chunk) => {
        const found = /ws:\/\/\S+/.exec(chunk);
        if (found) resolve(found[0]);
      });
    });
    const targets = await (await fetch(`http://127.0.0.1:${new URL(endpoint).port}/json/list`)).json();
    const socket = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve) => { socket.onopen = resolve; });
    let id = 0;
    const pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      pending.get(message.id)?.(message.result);
    };
    const send = (method, params) => new Promise((resolve) => {
      pending.set(++id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    await send('Page.navigate', { url });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      await sleep(250);
      const { result } = await send('Runtime.evaluate', { expression: 'document.getElementById("results")?.textContent' });
      if (result.value) {
        socket.close();
        return JSON.parse(Buffer.from(result.value, 'base64').toString('utf8'));
      }
    }
    throw new Error('fixture produced no results');
  } finally {
    browser.kill();
  }
}

async function main() {
  const chrome = resolveChrome();
  const port = await findFreePort();
  const base = `http://127.0.0.1:${port}`;
  const vite = spawn(process.execPath, [resolveViteBin(), '--port', String(port), '--strictPort', '--host', '127.0.0.1'], {
    cwd: CLIENT_DIR,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let viteLog = '';
  vite.stdout.on('data', (chunk) => { viteLog += chunk; });
  vite.stderr.on('data', (chunk) => { viteLog += chunk; });
  const profile = makeChromeProfile(chrome, 'v2fixes-chrome-');
  try {
    await waitForUrl(`${base}${FIXTURE_PATH}`);
    // 预热模块转换与依赖优化，避免 Chrome 首访拿到 504 Outdated Optimize Dep
    await waitForUrl(`${base}/scripts/fixtures/v2fixes-fixture.jsx`);
    await sleep(800);
    const { results, failures } = await readResults(chrome, profile, `${base}${FIXTURE_PATH}`);
    for (const { name, ok, detail } of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    for (const f of failures) console.log('FAILURE ' + f);
    const failed = failures.length + results.filter((item) => !item.ok).length;
    console.log(`\n===== v2.0.0 修复票 验收：${results.length - failed}/${results.length} PASS =====`);
    process.exitCode = failed ? 1 : 0;
  } catch (error) {
    throw new Error(`${error.message}\nvite log:\n${viteLog.slice(-1500)}`);
  } finally {
    vite.kill();
    fs.rmSync(profile.dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
