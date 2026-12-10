// 核验产出的落盘边界（#116）：映射与证据含可识别数据，只写入操作者明确指定的仓库外目录。

const fs = require('fs');
const path = require('path');
const { AccountAuditError } = require('./errors');

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, '../../..'));

/** 解析符号链接后的真实目标（目标本身可以尚不存在）。 */
function realTarget(target) {
  const missing = [];
  let existing = path.resolve(target);
  while (!fs.existsSync(existing)) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.join(fs.realpathSync(existing), ...missing);
}

/** 校验并创建输出目录；必须为空，避免覆盖或混入上一次核验。 */
function prepareOutputDirectory(target) {
  const directory = realTarget(target);
  const refuse = message => { throw new AccountAuditError('UNSAFE_OUTPUT', message); };
  for (let current = directory; ; current = path.dirname(current)) {
    if (current === REPO_ROOT || fs.existsSync(path.join(current, '.git'))) refuse('输出目录不能位于 git 仓库内：请用 --out 指定仓库外的受控目录');
    if (path.dirname(current) === current) break;
  }
  if (fs.existsSync(directory) && (!fs.statSync(directory).isDirectory() || fs.readdirSync(directory).length)) refuse('输出目录已有内容：每次核验请使用新的空目录');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function writeOutputs(directory, { mapping, report, decisionsTemplate, evidence }) {
  const json = value => `${JSON.stringify(value, null, 2)}\n`;
  const contents = {
    'audit-report.md': report,
    'account-mapping.json': json(mapping),
    'decisions.template.json': json(decisionsTemplate),
    'exception-evidence.json': json(evidence)
  };
  return Object.entries(contents).map(([name, content]) => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    return file;
  });
}

module.exports = { prepareOutputDirectory, writeOutputs };
