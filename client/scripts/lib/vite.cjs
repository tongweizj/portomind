/**
 * 验证脚本共用的 vite 入口：按 Node 模块解析查找，不假设依赖提升到仓库根。
 */
const path = require('path');

const VITE_BIN = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');

module.exports = { VITE_BIN };
