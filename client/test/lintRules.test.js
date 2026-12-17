import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

// 固定 lint 的规则效果：工具链升级不得悄悄关掉现有检查，也不得顺带启用新的规则集。
const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

async function lint(code) {
  const [result] = await eslint.lintText(code, { filePath: 'src/__lint_probe__.jsx' });
  return result.messages.map(({ ruleId, severity }) => [ruleId, severity]);
}

test('条件调用 Hook 报错', async () => {
  const messages = await lint(`import { useState } from 'react';
export default function Probe({ on }) {
  if (on) {
    const [value] = useState(1);
    return <p>{value}</p>;
  }
  return null;
}
`);
  assert.deepEqual(messages, [['react-hooks/rules-of-hooks', 2]]);
});

test('effect 缺依赖告警', async () => {
  const messages = await lint(`import { useEffect } from 'react';
export default function Probe({ id }) {
  useEffect(() => { document.title = id; }, []);
  return null;
}
`);
  assert.deepEqual(messages, [['react-hooks/exhaustive-deps', 1]]);
});

test('组件文件导出非组件值告警', async () => {
  const messages = await lint(`export const helper = () => 1;
export default function Probe() {
  return <p>x</p>;
}
`);
  assert.deepEqual(messages, [['react-refresh/only-export-components', 1]]);
});

test('未启用 React Compiler 规则（effect 内同步 setState 不报）', async () => {
  const messages = await lint(`import { useEffect, useState } from 'react';
export default function Probe({ id }) {
  const [value, setValue] = useState(null);
  useEffect(() => { setValue(id); }, [id]);
  return <p>{value}</p>;
}
`);
  assert.deepEqual(messages, []);
});
