// 规范化内容摘要（#116）：键序无关，BSON 类型经 EJSON 归一；同一内容在任何机器上得到同一摘要。

const crypto = require('crypto');
const mongoose = require('mongoose');

const { EJSON } = mongoose.mongo.BSON;

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])]));
  }
  return value;
}

function digest(value) {
  const canonical = JSON.stringify(sortKeys(JSON.parse(EJSON.stringify(value, { relaxed: false }))));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

module.exports = { digest };
