import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfigFromFile } from 'vite';

const read = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

test('构建注入的版本号取自仓库根 package.json', async () => {
  const configFile = fileURLToPath(new URL('../vite.config.js', import.meta.url));
  const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, configFile);
  const rootVersion = JSON.parse(read('../../package.json')).version;

  assert.equal(config.define?.__APP_VERSION__, JSON.stringify(rootVersion));
});
