#!/usr/bin/env node
/**
 * test-watchdog.cjs — 逐文件看门狗：每个测试文件一个独立进程组，单独计时，超时即整组关闭并记录。
 *
 * 为什么需要：`node --test --test-timeout` 只会把超时的用例判失败，进程里有未关闭的连接/定时器时
 * 进程本身不一定退出，整条命令会一直挂着。本脚本把「文件级」和「整次运行」两层上限落到进程上。
 *
 * 用法：
 *   npm run test:watch:server | test:watch:worker | test:watch      # 见根 package.json
 *   node scripts/test-watchdog.cjs --workspace server [选项] [测试文件...]
 *
 * 选项（毫秒）：
 *   --workspace <server|cron-worker>  决定工作目录与默认文件集（必填）
 *   --file-timeout 60000    单个文件（一个进程）上限
 *   --total-timeout 600000  整次运行上限；到点后不再启动新文件，并关闭仍在跑的进程
 *   --test-timeout 30000    传给 node --test 的单条用例上限
 *   --grace 5000            先 SIGTERM，等待这么久仍未退出再 SIGKILL
 *   --concurrency <n>       并行文件数，默认 CPU 数 − 1
 *   --require <file>        传给 node 的预加载文件，可重复（如真实库预加载 realDb.cjs）
 *   --log <path>            记录文件，默认 <LOG_DIR 或仓库根 logs>/test-timeouts.jsonl
 *
 * 记录文件格式（JSON Lines，每行一个对象，v=1，仅追加）：
 *   {"v":1,"type":"timeout","ts":ISO,"workspace","file","reason":"file-limit"|"total-limit",
 *    "limitMs","elapsedMs","signal":"SIGTERM"|"SIGKILL","pid","outputTail":"最后约 4KB 输出（连接串已脱敏）"}
 *   {"v":1,"type":"run","ts":ISO,"workspace","files","passed","failed","timedOut","skipped","durationMs",
 *    "limits":{"fileMs","totalMs","testMs"}}
 * 规则详见 docs/agents/TESTING.md「测试进程超时」。
 *
 * 退出码：0 全部通过；1 有失败、超时或未执行的文件；2 参数错误。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WORKSPACES = {
  server: { dir: 'server', roots: ['test/integration'] },
  'cron-worker': { dir: 'cron-worker', roots: ['test'] }
};
const TEST_FILE = /\.test\.(cjs|mjs|js)$/;
const TAIL_BYTES = 4096;

const redact = text => text.replace(/\/\/[^@/\s]*@/g, '//***@');

function discover(cwd, roots) {
  const found = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (TEST_FILE.test(entry.name)) found.push(full);
    }
  };
  roots.forEach(root => walk(path.join(cwd, root)));
  return found.sort();
}

function killGroup(pid, signal) {
  try { process.kill(-pid, signal); return true; } catch { return false; }
}

function append(logPath, record) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify({ v: 1, ...record })}\n`);
}

/** 运行看门狗。返回 { passed, failed, timedOut, skipped, results }。 */
async function runWatchdog(options) {
  const {
    workspace, cwd, files, requires = [], logPath,
    fileTimeoutMs = 60_000, totalTimeoutMs = 600_000, testTimeoutMs = 30_000, graceMs = 5_000,
    concurrency = Math.max(1, os.cpus().length - 1), out = process.stdout
  } = options;
  const started = Date.now();
  const queue = [...files];
  const results = [];
  const running = new Set();
  let totalExpired = false;

  const runOne = file => new Promise((resolve) => {
    const args = ['--test', `--test-timeout=${testTimeoutMs}`, ...requires.flatMap(item => ['--require', item]), file];
    // 被测进程必须是独立的 node --test 运行；继承外层 runner 的上下文变量会让它把自己当成子进程而空跑。
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const begun = Date.now();
    let tail = '';
    let timeout = null; // { reason, limitMs, signal }
    let killTimer = null;
    const collect = (chunk) => { tail = (tail + chunk.toString()).slice(-TAIL_BYTES); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    const stop = (reason, limitMs) => {
      if (timeout) return;
      timeout = { reason, limitMs, signal: 'SIGTERM' };
      killGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => { timeout.signal = 'SIGKILL'; killGroup(child.pid, 'SIGKILL'); }, graceMs);
    };
    const limitTimer = setTimeout(() => stop('file-limit', fileTimeoutMs), fileTimeoutMs);
    const entry = { stop, file };
    running.add(entry);

    child.on('close', (code) => {
      clearTimeout(limitTimer);
      clearTimeout(killTimer);
      killGroup(child.pid, 'SIGKILL'); // 收尾：确保没有遗留的子孙进程
      running.delete(entry);
      const elapsedMs = Date.now() - begun;
      const rel = path.relative(cwd, file);
      if (timeout) {
        const record = { type: 'timeout', ts: new Date().toISOString(), workspace, file: rel, reason: timeout.reason,
          limitMs: timeout.limitMs, elapsedMs, signal: timeout.signal, pid: child.pid, outputTail: redact(tail) };
        append(logPath, record);
        out.write(`⏱ 超时已关闭 ${rel}（${timeout.reason}，上限 ${timeout.limitMs}ms，${timeout.signal}）\n`);
        resolve({ file: rel, status: 'timeout', elapsedMs });
      } else if (code === 0) {
        resolve({ file: rel, status: 'passed', elapsedMs });
      } else {
        out.write(`✖ 失败 ${rel}（退出码 ${code}，${elapsedMs}ms）\n${redact(tail).split('\n').slice(-12).join('\n')}\n`);
        resolve({ file: rel, status: 'failed', elapsedMs });
      }
    });
  });

  const totalTimer = setTimeout(() => {
    totalExpired = true;
    for (const entry of running) entry.stop('total-limit', totalTimeoutMs);
  }, totalTimeoutMs);

  const worker = async () => {
    while (queue.length && !totalExpired) results.push(await runOne(queue.shift()));
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) || 1 }, worker));
  clearTimeout(totalTimer);

  const count = status => results.filter(item => item.status === status).length;
  const summary = { passed: count('passed'), failed: count('failed'), timedOut: count('timeout'), skipped: queue.length, results };
  append(logPath, { type: 'run', ts: new Date().toISOString(), workspace, files: files.length, passed: summary.passed,
    failed: summary.failed, timedOut: summary.timedOut, skipped: summary.skipped, durationMs: Date.now() - started,
    limits: { fileMs: fileTimeoutMs, totalMs: totalTimeoutMs, testMs: testTimeoutMs } });
  out.write(`\n看门狗：${files.length} 个文件，通过 ${summary.passed}，失败 ${summary.failed}，超时 ${summary.timedOut}，未执行 ${summary.skipped}，`
    + `用时 ${Math.round((Date.now() - started) / 1000)}s；记录：${logPath}\n`);
  return summary;
}

function parseArgs(argv) {
  const options = { requires: [], positional: [] };
  const numeric = { '--file-timeout': 'fileTimeoutMs', '--total-timeout': 'totalTimeoutMs', '--test-timeout': 'testTimeoutMs',
    '--grace': 'graceMs', '--concurrency': 'concurrency' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--workspace') options.workspace = argv[++i];
    else if (arg === '--require') options.requires.push(argv[++i]);
    else if (arg === '--log') options.logPath = argv[++i];
    else if (numeric[arg]) {
      options[numeric[arg]] = Number(argv[++i]);
      if (!Number.isFinite(options[numeric[arg]]) || options[numeric[arg]] <= 0) throw new Error(`${arg} 需要正数`);
    } else if (arg.startsWith('--')) throw new Error(`未知参数 ${arg}`);
    else options.positional.push(arg);
  }
  if (!WORKSPACES[options.workspace]) throw new Error('--workspace 必须是 server 或 cron-worker');
  return options;
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(2); }
  const workspace = WORKSPACES[options.workspace];
  const cwd = path.join(ROOT, workspace.dir);
  const files = options.positional.length ? options.positional.map(item => path.resolve(cwd, item)) : discover(cwd, workspace.roots);
  const logPath = options.logPath || path.join(process.env.LOG_DIR || path.join(ROOT, 'logs'), 'test-timeouts.jsonl');
  const summary = await runWatchdog({ ...options, workspace: options.workspace, cwd, files, logPath,
    requires: options.requires.map(item => path.resolve(cwd, item)) });
  process.exit(summary.failed || summary.timedOut || summary.skipped ? 1 : 0);
}

if (require.main === module) main();
module.exports = { runWatchdog, discover, parseArgs, redact };
