/**
 * 验证脚本共用的 vite 入口：按 Node 模块解析查找，不假设依赖提升到仓库根。
 * 惰性解析（调用时才查找）：vite 缺失时 require 本模块不抛错，返回 null 由调用方给出友好提示。
 */
const path = require('path');

function resolveViteBin() {
  try {
    return path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

module.exports = { resolveViteBin };
