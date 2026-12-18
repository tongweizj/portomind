// 下载待处理流水 CSV（#169 / Spec #168）：把当前预览中无法入账的行（error / review）导出为 CSV，
// 前半部分沿用标准模板的表头与顺序（预填可可靠映射的字段，其余留空），后半部分附加原始报表字段与失败原因，
// 便于用户在 Excel 中补填后走标准 CSV 入口预览。
//
// 约定：
// - 导出范围只取预览当前处置为 error / review 的行；已通过（add / update / stage / transfer）、
//   已入账（skip，续传跳过）和明确跳过的行不导出。行序沿用预览的时间正序。
// - 预填只放能可靠映射的字段：原报表值经解析器映射得到；失败原因点名的无效值会被清空，并列入 missing_fields。
// - 默认遮蔽：账号只保留末 4 位（****1234）；描述 / 备注中的完整账号与「受益人」类标签后的姓名被替换。
// - 文本列（备注、原始描述等）以公式字符开头时加单引号前缀，避免在 Excel 中被当作公式。
// - 附加列追加在标准列之后；来源标识列 source_ref（#170）追加在 missing_fields 之后，不得改动已有列的位置。

const standardCsv = require('./standardCsv');
const { toCsvLine } = require('./csv');
const { businessError } = require('./common');
const { computePreview } = require('./preview');

const PENDING_DISPOSITIONS = Object.freeze(['error', 'review']);

const ADDITIONAL_COLUMNS = Object.freeze([
  'original_row', 'original_activity_type', 'original_action', 'original_symbol', 'original_date', 'original_description',
  'original_quantity', 'original_price', 'original_commission', 'original_net_amount', 'original_currency',
  'failure_code', 'failure_reason', 'missing_fields',
  // #170：服务端可验证的来源标识，只能追加在已有列之后
  'source_ref'
]);

const TEXT_COLUMNS = new Set(['notes', 'symbol', 'external_id', 'pair_group', 'original_activity_type', 'original_action',
  'original_symbol', 'original_description', 'failure_reason']);

function maskAccount(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return `****${text.replace(/\s+/g, '').slice(-4)}`;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 受益人 / 收款人标签后的姓名（到逗号、分号、换行或结尾）
const NAME_LABEL = /\b(beneficiary|payee|recipient)\b(\s*[:：=]?\s*)[^,;\n\r]+|(受益人|收款人)(\s*[:：=]?\s*)[^,;，；\n\r]+/gi;

function scrub(text, accountNumbers) {
  let out = String(text ?? '');
  for (const number of accountNumbers) {
    if (number) out = out.replace(new RegExp(escapeRegExp(number), 'g'), maskAccount(number));
  }
  return out.replace(NAME_LABEL, (match, label, sep, cnLabel, cnSep) => `${label || cnLabel}${sep ?? cnSep ?? ''}***`);
}

function asText(value) {
  const text = String(value ?? '');
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

function datePart(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? '').trim());
  return match ? match[1] : String(value ?? '').trim();
}

// 失败原因中被点名为无效的值（「…：<值>」），其对应的预填字段不可靠，清空
function clearUnreliable(fields, row) {
  const cleared = [];
  const reason = String(row.reason || '');
  if (!/^INVALID_/.test(row.code || '') && row.code !== 'SPLIT_RATIO_CONFLICT') return cleared;
  for (const key of standardCsv.COLUMN_KEYS) {
    const value = String(fields[key] ?? '').trim();
    if (value && reason.includes(`：${value}`)) {
      fields[key] = '';
      cleared.push(key);
    }
  }
  return cleared;
}

function missingFieldsOf(fields, row, cleared) {
  const rule = standardCsv.ACTIVITY_RULES[String(fields.activity_type || '').trim().toLowerCase()];
  const missing = new Set(cleared);
  if (!rule) missing.add('activity_type');
  else {
    for (const key of rule.required || []) if (String(fields[key] ?? '').trim() === '') missing.add(key);
  }
  return standardCsv.COLUMN_KEYS.filter(key => missing.has(key));
}

function originalOf(row) {
  const raw = row.raw || null;
  const fields = row.fields || {};
  if (raw) {
    return {
      original_activity_type: raw['activity type'], original_action: raw.action, original_symbol: raw.symbol,
      original_date: datePart(raw['transaction date']), original_description: raw.description,
      original_quantity: raw.quantity, original_price: raw.price, original_commission: raw.commission,
      original_net_amount: raw['net amount'], original_currency: raw.currency
    };
  }
  return {
    original_activity_type: fields.activity_type, original_action: '', original_symbol: fields.symbol,
    original_date: fields.trade_date, original_description: fields.notes,
    original_quantity: fields.quantity, original_price: fields.unit_price, original_commission: fields.commission,
    original_net_amount: fields.cash_amount, original_currency: fields.cash_currency
  };
}

function pendingRecordOf(row) {
  const fields = { ...(row.fields || {}) };
  const accountNumbers = [row.raw?.['account #'], fields.account_number].filter(Boolean).map(value => String(value).trim());
  const cleared = clearUnreliable(fields, row);
  const missing = missingFieldsOf(fields, row, cleared);
  const original = originalOf(row);
  const record = {
    ...Object.fromEntries(standardCsv.COLUMN_KEYS.map(key => [key, fields[key] ?? ''])),
    ...original,
    original_row: row.rowNumber,
    failure_code: row.code || '',
    failure_reason: row.reason || '',
    missing_fields: missing.join(','),
    source_ref: row.sourceRef || ''
  };
  record.account_number = maskAccount(fields.account_number);
  record.source_row = fields.source_row || String(row.rowNumber);
  for (const key of ['notes', 'original_description']) record[key] = scrub(record[key], accountNumbers);
  for (const key of TEXT_COLUMNS) record[key] = asText(record[key]);
  return record;
}

/** 由预览行生成 CSV 文本（UTF-8 BOM + CRLF，便于 Excel 直接识别中文）。 */
function buildPendingCsv(rows) {
  const columns = [...standardCsv.COLUMN_KEYS, ...ADDITIONAL_COLUMNS];
  const lines = [toCsvLine(columns)];
  for (const row of rows) {
    const record = pendingRecordOf(row);
    lines.push(toCsvLine(columns.map(key => record[key] ?? '')));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/**
 * 以与预览相同的入参重算预览，导出全部错误与待核对行。
 * 无法识别任何流水（表头 / 整批问题）或没有待处理行时抛 422，由页面提示。
 */
async function downloadPendingCsv(accountId, input) {
  const preview = await computePreview(accountId, input);
  const missingColumns = preview.blockingReasons.find(reason => reason.code === 'MISSING_COLUMNS');
  if (missingColumns) {
    throw businessError(422, 'PENDING_CSV_UNAVAILABLE', `无法识别报表中的流水，请先解决整批问题：${missingColumns.reason}`);
  }
  const rows = preview.rows.filter(row => PENDING_DISPOSITIONS.includes(row.disposition));
  if (rows.length === 0) throw businessError(422, 'NO_PENDING_ROWS', '没有待处理的流水');
  return { csv: buildPendingCsv(rows), count: rows.length };
}

module.exports = { downloadPendingCsv, buildPendingCsv, pendingRecordOf, ADDITIONAL_COLUMNS, PENDING_DISPOSITIONS };
