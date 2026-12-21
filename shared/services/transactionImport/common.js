// 流水导入各模块共用的小工具（代码审查 T2：此前在 index / commit / transfers / matching / pairing 各有一份）。
// - businessError：带 HTTP status / code（/ details）的业务错误，由 server 统一归一；
// - sha256：字符串原样、其他值 JSON 序列化后取摘要（previewToken、rawHash、划转组号共用）；
// - markError / markReview / markSkip：设置预览行的处置（disposition）与原因，处置取值见 IMPORT_DISPOSITIONS；
// - tradingCurrencyOf：候选行的证券交易币种（报表给出的 listingCurrency，否则现金币种），无则 null。

const crypto = require('crypto');
const { ASSET_CURRENCIES } = require('../../constants/asset.constants');

/**
 * 账本批次（导入、划转、成对删除）各步写入的写关注：落盘日志后才应答。
 * mongod 默认约 100ms 才刷日志；若它在写入途中崩溃重启，本进程先前已应答的写入可能丢失，
 * 而之后的写入却落在重启后的实例上（如删除日志丢失而删除生效、批次丢失而 pending 行留下），恢复便无从依据。
 */
const DURABLE = Object.freeze({ writeConcern: { j: true } });

function businessError(status, code, message, details) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function sha256(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

function markError(row, code, reason) {
  row.disposition = 'error';
  row.code = code;
  row.reason = reason;
}

function markReview(row, code, reason, options) {
  row.disposition = 'review';
  row.code = code;
  row.reason = reason;
  row.options = options;
}

function markSkip(row, code, reason) {
  row.disposition = 'skip';
  row.code = code;
  row.reason = reason;
}

function tradingCurrencyOf(candidate) {
  return candidate.listingCurrency || candidate.cashCurrency || null;
}

/** 账本流水在指纹中的键：流水号 + 最后更新时间（任一变化都使旧预览作废）。 */
const ledgerKeyOf = tx => `${tx._id}:${new Date(tx.updatedAt || 0).getTime()}`;

/** 币种必须是支持的资产币种，否则 400 INVALID_CURRENCY（subject 为出错字段的描述）。 */
function assertCurrency(currency, subject = '币种') {
  if (!ASSET_CURRENCIES.includes(currency)) {
    throw businessError(400, 'INVALID_CURRENCY', `${subject}须为 ${ASSET_CURRENCIES.join(' / ')} 之一：${currency}`);
  }
  return currency;
}

module.exports = { ledgerKeyOf, assertCurrency, DURABLE, businessError, sha256, markError, markReview, markSkip, tradingCurrencyOf };
