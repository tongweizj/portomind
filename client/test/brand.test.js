// #153：浏览器按 index.html 与 manifest 取图标。期望清单来自
// docs/prototypes/portomind-brand/PortoMind-Brand-Kit-v2.pdf §07–§08。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const publicDir = new URL('../public/', import.meta.url);
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const asset = (path) => new URL(`.${path}`, publicDir);
/** PNG 宽高位于 IHDR 块（文件第 16–23 字节） */
const pngSize = (url) => {
  const buf = readFileSync(url);
  return `${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`;
};

test('index.html 声明品牌规范要求的图标，且文件都存在', () => {
  const hrefs = [...html.matchAll(/<link\s[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  for (const required of [
    '/favicon/favicon-16.png',
    '/favicon/favicon-32.png',
    '/favicon/favicon.ico',
    '/favicon/apple-touch-icon.png',
    '/favicon/site.webmanifest',
  ]) assert.ok(hrefs.includes(required), `index.html 未声明 ${required}`);
  for (const href of hrefs) assert.ok(existsSync(asset(href)), `缺少 ${href}`);
});

test('PNG 图标的实际尺寸与声明一致', () => {
  assert.equal(pngSize(asset('/favicon/favicon-16.png')), '16x16');
  assert.equal(pngSize(asset('/favicon/favicon-32.png')), '32x32');
  assert.equal(pngSize(asset('/favicon/apple-touch-icon.png')), '180x180');
  const { icons } = JSON.parse(readFileSync(asset('/favicon/site.webmanifest'), 'utf8'));
  assert.ok(icons.some((icon) => icon.purpose === 'maskable'), '缺少 maskable 图标');
  for (const icon of icons) assert.equal(pngSize(asset(`/favicon/${icon.src}`)), icon.sizes, icon.src);
});

test('iOS 主屏图标不透明（iOS 会把透明区域填黑）', () => {
  // PNG 颜色类型位于第 25 字节：2 = RGB（无 alpha 通道）
  assert.equal(readFileSync(asset('/favicon/apple-touch-icon.png'))[25], 2);
});
