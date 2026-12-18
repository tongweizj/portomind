// 上传修正 CSV 回原导入批次（#170 / Spec #168）：把用户在「下载待处理 CSV」（#169）基础上补填的标准字段
// 应用到原报表行，之后沿用 computePreview 的全部校验重新预览。
//
// 约定：
// - 对应关系只认来源标识 source_ref = sha256(账户, 格式, 行键, 原始行内容)；CSV 里的 original_row 仅供阅读，不参与定位。
//   上传时用同一份原报表重算每一行的来源标识再比对，因此换账户、换报表或被篡改的标识都找不到对应行。
//   来源标识不含完整账号与受益人姓名（账号列剔除，自由文本按待处理 CSV 同一规则遮蔽后入摘要），避免下载文件中的哈希成为穷举凭据。
// - 「未改动」按下载时的导出值比较：与导出值相同的单元格沿用原报表行的字段（还原被遮蔽的账号、姓名与文本前缀），
//   只有用户实际改过的单元格才以 CSV 内容覆盖；账号始终取原报表行，遮蔽值不可能被当真实值写入。
// - 所有单元格都未改动的行保持原状态；含重复来源标识的行两条记录都不采信；没有对应行的记录进 unmatched。
// - 已入账的原报表行（来源标识已有入账流水）只展示已有结果，不再应用修正；进一步改动走现有流水更正流程。

const standardCsv = require('./standardCsv');
const questradeXlsx = require('./questradeXlsx');
const { parseCsv } = require('./csv');
const { businessError, sha256 } = require('./common');
const { scrub } = require('./scrub');

const REF_VERSION = 'source-ref-1';

/**
 * 原报表行的来源标识：账户 + 格式 + 行键 + 遮蔽后的原始行内容。
 * 账号列整体剔除；其余自由文本（描述 / 备注）先按待处理 CSV 的同一规则遮蔽账号与受益人姓名再入摘要，
 * 因此下载文件里可见的内容加上其余已知字段，也无法据哈希穷举账号或姓名。
 * 对同一份原报表重算结果稳定；描述中不含账号 / 受益人标签的行，来源标识与旧版相同。
 */
function sourceRefOf(accountId, format, row) {
  const source = row.raw || row.fields || {};
  const accountNumbers = [row.raw?.['account #'], row.fields?.account_number, source['account #'], source.account_number]
    .filter(Boolean).map(value => String(value).trim());
  const { 'account #': _a, account_number: _b, ...rest } = source;
  const content = Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, typeof value === 'string' ? scrub(value, accountNumbers) : value]));
  return sha256([REF_VERSION, String(accountId), format, row.rowKey, content]);
}

// 与 pendingCsv.asText 互逆：导出时以公式字符开头的文本列加了单引号前缀
function fromText(value) {
  const text = String(value ?? '');
  return /^'[=+\-@\t\r]/.test(text) ? text.slice(1) : text;
}

const DATE_KEYS = new Set(['trade_date', 'settlement_date']);
const NUMBER_KEYS = new Set(['quantity', 'unit_price', 'cash_amount', 'commission', 'transfer_cost', 'transfer_fx_rate']);
const pad = number => String(number).padStart(2, '0');

// 比较「是否被用户改过」用的规范形：Excel 会把 2024-01-05 改写成 1/5/2024、100.50 改成 100.5，这类格式变化不算改动。
function comparable(key, value) {
  const text = fromText(value).trim();
  if (DATE_KEYS.has(key)) {
    const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T].*)?$/.exec(text);
    if (iso) return `${iso[1]}-${pad(iso[2])}-${pad(iso[3])}`;
    const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
    if (us) return `${us[3]}-${pad(us[1])}-${pad(us[2])}`;
  }
  if (NUMBER_KEYS.has(key) && text !== '') {
    const number = Number(text.replace(/,/g, ''));
    if (Number.isFinite(number)) return String(number);
  }
  return text;
}

function decodeCorrectionFile(file) {
  if (!file || typeof file !== 'object' || typeof file.content !== 'string') {
    throw businessError(400, 'INVALID_CORRECTION_FILE', 'corrections.content must be a string');
  }
  const encoding = file.encoding || 'text';
  if (!['text', 'base64'].includes(encoding)) throw businessError(400, 'INVALID_CORRECTION_FILE', 'corrections.encoding must be text or base64');
  return {
    name: file.name === undefined ? '' : String(file.name).slice(0, 255),
    text: (encoding === 'base64' ? Buffer.from(file.content, 'base64').toString('utf8') : file.content).replace(/^\uFEFF/, '')
  };
}

function parseCorrectionRecords(file) {
  const records = parseCsv(file.text);
  const [headerRecord, ...dataRecords] = records;
  const headers = (headerRecord?.cells || []).map(cell => cell.trim());
  const refIndex = headers.findIndex(header => header.toLowerCase() === 'source_ref');
  if (refIndex < 0) {
    throw businessError(400, 'CORRECTION_NOT_PENDING_CSV', '这不是由本批次「下载待处理 CSV」生成的文件：缺少来源标识列 source_ref');
  }
  return { mapping: standardCsv.autoMapping(headers), refIndex, records: dataRecords };
}

/**
 * 把修正应用到解析后的原报表行（就地修改 rows，须在计算处置之前调用）。
 * baselineRows：同一输入、不带修正的预览行（提供下载时的导出值与处置）。
 * 返回写入预览响应的汇总。
 */
function applyCorrections({ corrections, rows, baselineRows, defaultTimeZone }) {
  // 懒加载：pendingCsv 依赖 preview，preview 依赖本模块
  const { pendingRecordOf } = require('./pendingCsv');
  const file = decodeCorrectionFile(corrections);
  const { mapping, refIndex, records } = parseCorrectionRecords(file);
  const baselineByRef = new Map(baselineRows.map(row => [row.sourceRef, row]));
  const targetByRef = new Map(rows.map(row => [row.sourceRef, row]));
  const refOf = record => String(record.cells[refIndex] ?? '').trim();
  const seen = new Map();
  for (const record of records) seen.set(refOf(record), (seen.get(refOf(record)) || 0) + 1);

  const report = { fileName: file.name, total: records.length, applied: 0, unchanged: 0, alreadyImported: 0, rejected: 0, unmatched: [] };
  const reject = (target, code, reason, count = 1) => {
    target.correction = { status: 'rejected', code, reason };
    report.rejected += count;
  };

  for (const record of records) {
    const ref = refOf(record);
    if (!ref) {
      report.unmatched.push({ line: record.line, code: 'MISSING_SOURCE_REF', reason: '缺少来源标识（source_ref），无法对应到原报表行' });
      continue;
    }
    const baseline = baselineByRef.get(ref);
    const target = targetByRef.get(ref);
    if (!baseline || !target) {
      report.unmatched.push({ line: record.line, code: 'UNKNOWN_SOURCE_REF', reason: '来源标识与本批次的原报表行不匹配（可能来自其他账户、其他报表，或标识被改动）' });
      continue;
    }
    if (seen.get(ref) > 1) {
      // 汇总按记录计：每条重复记录各计一次，使各项之和等于 total
      if (target.correction?.code !== 'DUPLICATE_SOURCE_REF') reject(target, 'DUPLICATE_SOURCE_REF', '修正文件中有多条记录引用同一来源标识，均未采信', seen.get(ref));
      continue;
    }
    if (baseline.disposition === 'skip' && baseline.code === 'ALREADY_IMPORTED') {
      target.correction = { status: 'already_imported', code: 'ALREADY_IMPORTED', reason: '该原报表行已入账，显示已有结果；进一步改动请走流水更正流程' };
      report.alreadyImported += 1;
      continue;
    }
    if (baseline.disposition === 'skip') {
      reject(target, 'CORRECTION_NOT_APPLICABLE', `该行已被跳过（${baseline.reason || baseline.code}），修正未采信`);
      continue;
    }

    const exported = pendingRecordOf(baseline);
    const fields = { ...(baseline.fields || {}) };
    let changed = false;
    for (const [index, key] of Object.entries(mapping)) {
      if (key === 'account_number') continue;
      const value = record.cells[Number(index)] ?? '';
      if (comparable(key, value) === comparable(key, exported[key])) continue;
      fields[key] = fromText(value);
      changed = true;
    }
    if (!changed) {
      target.correction = { status: 'unchanged', code: null, reason: null };
      report.unchanged += 1;
      continue;
    }
    const { candidate, error } = standardCsv.normalizeRow(fields, { defaultTimeZone });
    if (candidate && target.raw) questradeXlsx.decorateCandidate(candidate, target.raw, target.symbolMapRequired);
    target.fields = fields;
    target.candidate = candidate || null;
    target.error = error || null;
    target.correction = { status: 'applied', code: null, reason: null };
    report.applied += 1;
  }
  return report;
}

module.exports = { sourceRefOf, applyCorrections };
