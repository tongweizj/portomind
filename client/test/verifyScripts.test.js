// #164：vite 8 之后装在 client/node_modules，验证脚本不能再假设它被提升到仓库根。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const scriptsDir = new URL('../scripts/', import.meta.url);

test('验证脚本用的 vite 入口能解析到实际安装位置', () => {
  assert.ok(existsSync(require('../scripts/lib/vite.cjs').resolveViteBin()));
});

test('验证脚本不写死 node_modules 下的 vite 路径', () => {
  const offenders = readdirSync(scriptsDir)
    .filter((name) => /\.(c|m)?js$/.test(name))
    .filter((name) => /node_modules['"]?\s*[,/]\s*['"]?vite\b/.test(
      readFileSync(new URL(name, scriptsDir), 'utf8'),
    ));
  assert.deepEqual(offenders, []);
});
