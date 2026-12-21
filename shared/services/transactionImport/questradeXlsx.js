// Questrade 原格式 XLSX（Activities 工作表，TASK-102 / #102）。
// 只做「原报表列 → 标准列」的映射，逐行规范化复用 standardCsv.normalizeRow（规则唯一来源）。
//
// 原报表约定（见 docs/handbook/technical/API_CONTRACT.md「Questrade 原格式」）：
// - 工作簿由 exceljs 在服务端解析；导出包使用 x: 前缀命名空间与非 sheetN 的工作表文件名，
//   exceljs 不识别，读取前先把包规范化（normalizePackage）。全部单元格可能都是字符串。
// - 行按时间倒序（新 → 旧），输出前翻转为正序（#96 sequence 约定）；行号保留原工作表行号。
// - 日期恒为「YYYY-MM-DD 12:00:00 AM」，只取日期（仅日期精度，不涉及时区）。
// - 非零佣金为负数（扣款），映射为正的佣金绝对值；正数佣金（返佣）不猜，按无效报错。
// - 现金类行的数量 / 单价为 0，忽略；金额取 Net Amount（带符号）。
// - 换汇（FXT）：每端一行，不设组号，由预览按同账户同日配对（#101）。
// - 拆股（Dividends / DIS，描述含 SPLIT ON n SHS）：拆股比例 = (n + 份额变动) : n（#98）。
// - RESP 双端转户（#186）：独立 RESP 的 TFO（转出，证券与现金）与 Family RESP 的 TF6（转入，承接成本在描述的 TRANSFER BOOK VALUE，
//   冒号可有可无）。Activity Type 为 Transfers 的无标的 TFO / TF6 是跨账户现金划转的一端（candidate.cashTransfer），
//   与对端账户的另一端成对入账；其余 TF6 现金流入（如 Deposits）仍是普通入金。
// - 证券划转（Other / BRW，跨币种 journal）：数量负为转出、正为转入；同账户同日同代码一出一入设共同组号；
//   转入行描述中的 BOOK VALUE 为转入币种的承接成本（#99）。
// - 标的可能是裸代码（缺 .TO 后缀）或 Questrade 内部代码：裸代码在 US / CA 已有资产中按报表币种唯一解析；
//   内部代码与跨币种划转的转入端由用户在页面提供代码映射（symbolMap），否则进入待核对，不猜。

const crypto = require('crypto');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const standardCsv = require('./standardCsv');

const SHEET_NAME = 'Activities';
const SPREADSHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

const REQUIRED_HEADERS = Object.freeze([
  'Transaction Date', 'Settlement Date', 'Action', 'Symbol', 'Description', 'Quantity', 'Price',
  'Commission', 'Net Amount', 'Currency', 'Account #', 'Activity Type'
]);

// 裸代码可能的市场：Questrade 交易美股与加股
const MARKET_CANDIDATES = Object.freeze(['US', 'CA']);
// Questrade 内部证券代码（如字母 + 6 位数字），不是交易代码
const INTERNAL_CODE = /^[A-Z]\d{5,}$/;

function fileError(message) {
  const error = new Error(message);
  error.status = 400;
  error.code = 'INVALID_IMPORT_FILE';
  return error;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把非常规但合法的 OOXML 包整理成 exceljs 可读的形状：去 BOM、
 * spreadsheetml 命名空间前缀（x:）改为默认命名空间、工作表文件改名为 sheetN.xml 并同步关系与内容类型。
 */
async function normalizePackage(buffer) {
  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw fileError('文件不是有效的 XLSX 工作簿');
  }
  const names = Object.keys(zip.files).filter(name => !zip.files[name].dir);
  const renames = new Map();
  let next = 1;
  const taken = new Set(names.map(name => (/^xl\/worksheets\/sheet(\d+)\.xml$/.exec(name) || [])[1]).filter(Boolean));
  for (const name of names) {
    if (/^xl\/worksheets\/[^/]+\.xml$/.test(name) && !/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) {
      while (taken.has(String(next))) next += 1;
      taken.add(String(next));
      renames.set(name, `xl/worksheets/sheet${next}.xml`);
    }
  }
  for (const name of names) {
    if (!/\.(xml|rels)$/i.test(name)) continue;
    let xml = (await zip.file(name).async('string')).replace(/^\uFEFF/, '');
    const prefix = new RegExp(`xmlns:(\\w+)="${escapeRegExp(SPREADSHEET_NS)}"`).exec(xml)?.[1];
    if (prefix) {
      xml = xml
        .replace(new RegExp(`<(/?)${prefix}:`, 'g'), '<$1')
        .replace(new RegExp(`xmlns:${prefix}="`, 'g'), 'xmlns="');
    }
    for (const [from, to] of renames) {
      const tail = from.slice('xl/'.length);
      xml = xml.split(`/${from}"`).join(`/${to}"`).split(`"${tail}"`).join(`"${to.slice('xl/'.length)}"`);
    }
    zip.file(name, xml);
  }
  for (const [from, to] of renames) {
    zip.file(to, await zip.file(from).async('nodebuffer'));
    zip.remove(from);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function cellText(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map(part => part.text).join('');
    if ('result' in value) return cellText(value.result);
    if ('text' in value) return String(value.text);
    return '';
  }
  return String(value).trim();
}

async function readActivitiesSheet(buffer) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(await normalizePackage(buffer));
  } catch (error) {
    if (error.code === 'INVALID_IMPORT_FILE') throw error;
    throw fileError('文件不是有效的 XLSX 工作簿');
  }
  const sheet = workbook.worksheets.find(item => item.name.trim().toLowerCase() === SHEET_NAME.toLowerCase());
  if (!sheet) throw fileError(`工作簿中没有 ${SHEET_NAME} 工作表`);
  const headerValues = sheet.getRow(1).values || [];
  const headers = [];
  for (let column = 1; column < headerValues.length; column += 1) headers.push(cellText(headerValues[column]));
  const records = [];
  for (let line = 2; line <= sheet.rowCount; line += 1) {
    const values = sheet.getRow(line).values || [];
    const raw = {};
    let blank = true;
    headers.forEach((header, index) => {
      const text = cellText(values[index + 1]);
      if (text) blank = false;
      if (header) raw[header.toLowerCase()] = text;
    });
    if (!blank) records.push({ line, raw });
  }
  return { headers: headers.filter(Boolean), records };
}

function datePart(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? '').trim());
  return match ? match[1] : String(value ?? '').trim();
}

function numberOf(value) {
  const text = String(value ?? '').trim().replace(/,/g, '');
  return text === '' ? NaN : Number(text);
}

function trimNumber(value) {
  return String(Number(value.toFixed(8)));
}

// TF6（#173）：外部转入。有标的且份额为正是证券转入（承接成本见描述 BOOK VALUE），无标的是现金转入；
// 份额与金额证据不足以区分时不猜，按不支持报错并说明原因。
// TFO（#186）：外部转出（对应另一账户的 TF6 转入）。有标的且份额为负是证券转出，无标的且金额为负是现金转出。
function tfoOf({ symbol, quantity, net }) {
  if (symbol) {
    if (quantity < 0) return { activity: 'transfer_out' };
    return { activity: null, reason: 'TFO 有标的但份额不为负，无法确认是证券转出，需人工核对' };
  }
  if (Number.isFinite(quantity) && quantity !== 0) return { activity: null, reason: 'TFO 份额不为 0 但没有标的，需人工核对' };
  if (net < 0) return { activity: 'cash_out' };
  return { activity: null, reason: 'TFO 没有标的且金额不为负，无法确认是现金转出，需人工核对' };
}

function tf6Of({ symbol, quantity, net }) {
  if (symbol) {
    if (quantity > 0) return { activity: 'transfer_in' };
    if (quantity < 0) return { activity: 'transfer_out' };
    return { activity: null, reason: 'TF6 有标的但份额为 0，无法区分证券转入与现金转入，需人工核对' };
  }
  if (Number.isFinite(quantity) && quantity !== 0) return { activity: null, reason: 'TF6 份额不为 0 但没有标的，需人工核对' };
  if (net > 0) return { activity: 'cash_in' };
  if (net < 0) return { activity: 'cash_out' };
  return { activity: null, reason: 'TF6 没有标的也没有金额，需人工核对' };
}

// RESP 补助相关活动（#173）：无论落在哪个 Activity Type，已确认的实际现金变动按带符号净额记账，
// 方向取净额符号（入账为 cash_in，扣回为 cash_out）；补助 / 冲正的资金原因报表没有写明，入账后保留「待补充」状态。
const GRANT_ACTIONS = Object.freeze(['GRT', 'EGT', 'CBT', 'CFT']);

function grantOf(net) {
  if (net > 0) return { activity: 'cash_in' };
  if (net < 0) return { activity: 'cash_out' };
  return { activity: null, reason: '补助相关活动金额为 0，没有可入账的现金变动，需人工核对' };
}

// CBR：零份额、零金额的记录没有账本影响，保留原行但不入账；有份额或金额则不猜
function cbrOf({ quantity, net }) {
  const zero = value => !Number.isFinite(value) || value === 0;
  if (zero(quantity) && zero(net)) {
    return { activity: null, skip: { code: 'ZERO_EFFECT_ACTIVITY', reason: 'CBR 份额与金额均为 0，没有账本影响，已保留原行不入账' } };
  }
  return { activity: null, reason: 'CBR 有份额或金额，含义不明，需人工核对' };
}

// 描述里「BENEFICIARY: <姓名>」或「BENE: <姓名>」（#187）标出供款 / 补助所属受益人（与待处理 CSV 的遮蔽规则同一标签）。
// 只认带冒号 / 等号的标签形式（普通描述里出现 beneficiary 一词不是姓名）。只保留姓名的摘要键（含账号，截断），不把姓名写入流水字段；没有标签即来源不明，返回 null。
function beneficiaryKeyOf(raw) {
  const match = /\b(?:beneficiary|bene)\s*[:：=]\s*([^,;\n\r]+)/i.exec(raw.description || '');
  const name = match ? match[1].trim().replace(/\s+/g, ' ').toUpperCase() : '';
  if (!name) return null;
  return crypto.createHash('sha256').update(JSON.stringify(['beneficiary', raw['account #'] || '', name])).digest('hex').slice(0, 16);
}

/** 现金流水的资金原因是否仍待补充：补助相关活动、负数供款冲正、正数费用返还。 */
function fundingReasonPending(raw, candidate) {
  if (candidate.kind !== 'cash' || candidate.action === 'tax') return false;
  const action = String(raw.action || '').toUpperCase();
  const net = numberOf(raw['net amount']);
  if (GRANT_ACTIONS.includes(action)) return true;
  if (raw['activity type'] === 'Deposits' && action === 'CON') return net < 0;
  if (raw['activity type'] === 'Fees and rebates') return net > 0;
  return false;
}

// #187：可从描述确定的非居民预扣税及退款。原因不明的负额分红不在此列（继续待核对）。
const WITHHELD_PATTERN = /\bNON-?\s?RES(?:IDENT)?\s+TAX\s+WITHHELD\b/i;
const REBATE_PATTERN = /\bWHT\s+REBATE\b/i;

/** 预扣税 / 退款的类别与来源依据；不是则返回 null。 */
function withholdingOf(raw) {
  const description = raw.description || '';
  const action = String(raw.action || '').toUpperCase();
  const net = numberOf(raw['net amount']);
  if (raw['activity type'] === 'Dividends' && action !== 'DIS' && net < 0 && WITHHELD_PATTERN.test(description)) {
    return { kind: 'withheld', source: 'NON-RES TAX WITHHELD' };
  }
  if (action === 'ADJ' && net > 0 && REBATE_PATTERN.test(description)) return { kind: 'refund', source: 'WHT REBATE' };
  return null;
}

/** 原报表 Activity Type / Action → 标准活动类型；不支持返回 { activity: null, reason }。 */
function activityOf(raw) {
  const type = raw['activity type'] || '';
  const action = (raw.action || '').toUpperCase();
  const net = numberOf(raw['net amount']);
  const quantity = numberOf(raw.quantity);
  const description = raw.description || '';
  if (GRANT_ACTIONS.includes(action)) return grantOf(net);
  if (action === 'CBR') return cbrOf({ quantity, net });
  if (withholdingOf(raw)) return { activity: 'tax' };
  if (action === 'TFO') return tfoOf({ symbol: String(raw.symbol || '').trim(), quantity, net });
  if (action === 'TF6') return tf6Of({ symbol: String(raw.symbol || '').trim(), quantity, net });
  switch (type) {
    case 'Trades':
      if (action === 'BUY') return { activity: 'buy' };
      if (action === 'SELL') return { activity: 'sell' };
      break;
    case 'Dividends':
      if (action === 'DIS') {
        return /\bSPLIT\b/i.test(description) ? { activity: 'split' } : { activity: null, reason: '非拆股的股份分派（DIS）' };
      }
      if (net > 0) return { activity: 'div_cash' };
      return { activity: null, reason: '分红金额不为正（可能是预扣税或冲正，需人工核对）' };
    case 'FX conversion':
      return { activity: 'fx' };
    case 'Other':
      if (action === 'BRW') {
        if (quantity < 0) return { activity: 'transfer_out' };
        if (quantity > 0) return { activity: 'transfer_in' };
      }
      break;
    case 'Fees and rebates':
      if (net < 0) return { activity: 'fee' };
      // 费用返还：已确认的实际现金流入，按带符号净额记为入金，原因待补充
      if (net > 0) return { activity: 'cash_in' };
      break;
    case 'Deposits':
      if (net > 0) return { activity: 'cash_in' };
      // 供款冲正：已确认的实际现金流出，记为出金，原因待补充
      if (action === 'CON' && net < 0) return { activity: 'cash_out' };
      break;
    case 'Withdrawals':
      if (net < 0) return { activity: 'cash_out' };
      break;
    case 'Interest':
      return { activity: 'interest' };
    default:
      break;
  }
  return { activity: null };
}

// 拆股描述「… SPLIT ON n SHS …」：n 为拆股前份额，比例 = (n + 份额变动) : n
function splitRatioOf(description, quantity) {
  const match = /SPLIT ON\s+([0-9]+(?:\.[0-9]+)?)\s+SHS/i.exec(description);
  const before = match ? Number(match[1]) : NaN;
  if (!(before > 0) || !Number.isFinite(quantity) || before + quantity <= 0) return '';
  return `${trimNumber(before + quantity)}:${trimNumber(before)}`;
}

function bookValueOf(description) {
  // 冒号可有可无（Family RESP 的「TRANSFER BOOK VALUE」无冒号，#186）
  const match = /BOOK VALUE\s*:?\s*\$?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i.exec(description);
  return match ? match[1].replace(/,/g, '') : '';
}

// 描述中的券商汇率「EXCHANGE RATE: 1.3500」（1 资产币种折合多少现金币种）；缺失或非正数为 null
function exchangeRateOf(description) {
  const match = /EXCHANGE RATE\s*[:=@]?\s*([0-9]+(?:\.[0-9]+)?)/i.exec(description || '');
  const rate = match ? Number(match[1]) : NaN;
  return rate > 0 ? rate : null;
}

function toStandardFields(raw, activity, line) {
  const description = raw.description || '';
  const fields = {
    activity_type: activity || '',
    trade_date: datePart(raw['transaction date']),
    settlement_date: datePart(raw['settlement date']),
    source_row: String(line),
    account_number: raw['account #'],
    symbol: raw.symbol,
    quantity: '',
    unit_price: '',
    commission: '',
    cash_amount: raw['net amount'],
    cash_currency: raw.currency,
    notes: description.slice(0, 500)
  };
  if (activity === 'buy' || activity === 'sell') {
    const commission = numberOf(raw.commission);
    fields.quantity = raw.quantity;
    fields.unit_price = raw.price;
    // 原报表扣款佣金为负数；0 保留为明确的零佣金
    fields.commission = Number.isFinite(commission) ? (commission === 0 ? '0' : String(-commission)) : raw.commission;
  } else if (activity === 'split') {
    fields.quantity = raw.quantity;
    fields.split_ratio = splitRatioOf(description, numberOf(raw.quantity));
    fields.cash_amount = '';
  } else if (activity === 'transfer_out' || activity === 'transfer_in') {
    fields.quantity = raw.quantity;
    fields.cash_amount = '';
    if (activity === 'transfer_in') {
      fields.transfer_cost = bookValueOf(description);
      if (fields.transfer_cost) fields.transfer_cost_currency = raw.currency;
    }
  } else if (activity === 'fx') {
    fields.symbol = '';
  }
  return fields;
}

function bareSymbol(symbol) {
  return String(symbol || '').trim().toUpperCase();
}

// BRW 柜台转换（#188）：同一证券在加元柜台（如 DLR）与美元柜台（如 DLR.U）以不同报表代码上市。
// 柜台族键 = 去掉美元柜台后缀 `.U` 的代码；只有族键相同且「加元柜台 ↔ 带 .U 的美元柜台」两端币种相反时才算候选柜台对。
const USD_COUNTER_SUFFIX = /\.U$/;

function counterFamily(symbol) {
  return bareSymbol(symbol).replace(USD_COUNTER_SUFFIX, '');
}

// 描述中的证券名称部分（去掉成本 / 换算依据 / 币种方向等日记账套话），用于两端互证是同一证券
const DESCRIPTION_NOISE = new Set(['JOURNAL', 'POSITION', 'FROM', 'TO', 'CAD', 'USD', 'BOOK', 'VALUE', 'CNV', 'THE', 'AND', 'COUNTER', 'ACTED', 'AGENT']);

function nameTokensOf(description) {
  const name = String(description || '').toUpperCase().split(/BOOK VALUE|CNV@/)[0];
  return new Set((name.match(/[A-Z]{3,}/g) || []).filter(word => !DESCRIPTION_NOISE.has(word)));
}

/** 不同柜台代码的两端：币种相反、加元端为裸代码、美元端为 .U 柜台，且描述的证券名称有共同词。返回依据或 null。 */
function counterEvidenceOf(out, into) {
  const outCode = bareSymbol(out.raw.symbol);
  const inCode = bareSymbol(into.raw.symbol);
  if (outCode === inCode) return null;
  const outCurrency = String(out.raw.currency || '').toUpperCase();
  const inCurrency = String(into.raw.currency || '').toUpperCase();
  const [cadLeg, usdLeg] = outCurrency === 'CAD' && inCurrency === 'USD' ? [out, into]
    : outCurrency === 'USD' && inCurrency === 'CAD' ? [into, out] : [null, null];
  if (!cadLeg || USD_COUNTER_SUFFIX.test(bareSymbol(cadLeg.raw.symbol)) || !USD_COUNTER_SUFFIX.test(bareSymbol(usdLeg.raw.symbol))) return null;
  const left = nameTokensOf(out.raw.description);
  const shared = [...nameTokensOf(into.raw.description)].filter(word => left.has(word));
  if (!shared.length) return null;
  return { basis: 'counter_symbol_and_description', cadSymbol: bareSymbol(cadLeg.raw.symbol), usdSymbol: bareSymbol(usdLeg.raw.symbol), sharedTerms: shared.slice(0, 5) };
}

// 证券划转：同账户同日同代码（或同柜台族）恰好一出一入 → 共同组号；跨币种时转入端是另一币种的上市代码，须用户映射。
// 同日多笔、一端缺失、柜台证据不足 → 不设组号，由预览阶段按「互为唯一候选 / 待核对」处理，绝不凭空补一对。
function pairTransfers(entries) {
  const groups = new Map();
  for (const entry of entries) {
    if (entry.activity !== 'transfer_out' && entry.activity !== 'transfer_in') continue;
    // 只有 BRW（日记账）两端按同日同代码配对；TF6 是外部转入，对手端在别的账户
    if (String(entry.raw.action || '').toUpperCase() !== 'BRW') continue;
    const key = [entry.raw['account #'], entry.fields.trade_date, counterFamily(entry.raw.symbol)].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  for (const legs of groups.values()) {
    const out = legs.filter(leg => leg.activity === 'transfer_out');
    const into = legs.filter(leg => leg.activity === 'transfer_in');
    if (out.length !== 1 || into.length !== 1) continue;
    const sameCode = bareSymbol(out[0].raw.symbol) === bareSymbol(into[0].raw.symbol);
    const evidence = sameCode ? null : counterEvidenceOf(out[0], into[0]);
    if (!sameCode && !evidence) continue;
    const group = `qt-brw-${out[0].fields.trade_date}-${counterFamily(out[0].raw.symbol)}`;
    out[0].fields.pair_group = group;
    into[0].fields.pair_group = group;
    if (evidence) {
      out[0].counterEvidence = evidence;
      into[0].counterEvidence = evidence;
    }
    const crossCurrency = (out[0].raw.currency || '') !== (into[0].raw.currency || '');
    if (crossCurrency && !/\.[A-Z]+$/i.test(into[0].raw.symbol || '')) into[0].symbolMapRequired = 'TRANSFER_LISTING';
  }
}

/**
 * 解析 Questrade 原格式 XLSX：返回 { headers, mapping: {}, rows, missingColumns }（同 PARSERS 契约）。
 * 输入为工作簿二进制（Buffer）；行按时间正序输出。
 */
async function parseQuestradeXlsx(buffer) {
  const { headers, records } = await readActivitiesSheet(buffer);
  const present = new Set(headers.map(header => header.toLowerCase()));
  const missingColumns = REQUIRED_HEADERS.filter(header => !present.has(header.toLowerCase()));

  const entries = records.map(({ line, raw }) => {
    const { activity, reason, skip } = activityOf(raw);
    return { line, raw, activity, reason, skip, fields: toStandardFields(raw, activity, line) };
  });
  pairTransfers(entries);

  const rows = entries.map(entry => {
    let candidate = null;
    let error = null;
    if (!entry.activity && entry.skip) {
      // 已识别但没有账本影响的行：保留原始字段，处置为跳过（不是错误）
      error = null;
    } else if (!entry.activity) {
      const type = entry.raw['activity type'] || '（空）';
      error = {
        code: 'UNSUPPORTED_ACTIVITY',
        reason: `Questrade 活动类型 ${type}${entry.raw.action ? ` / ${entry.raw.action}` : ''} 暂不支持导入${entry.reason ? `：${entry.reason}` : ''}`
      };
    } else {
      ({ candidate, error } = standardCsv.normalizeRow(entry.fields));
    }
    if (candidate) {
      decorateCandidate(candidate, entry.raw, entry.symbolMapRequired);
      if (entry.counterEvidence) candidate.counterEvidence = entry.counterEvidence;
    }
    return {
      rowKey: `R${entry.line}`,
      fileLine: entry.line,
      rowNumber: entry.line,
      rowNumberKind: 'original',
      fields: entry.fields,
      // 原报表行（小写列名），供「下载待处理 CSV」（#169）导出原始字段
      raw: entry.raw,
      symbolMapRequired: entry.symbolMapRequired || null,
      skip: entry.skip || null,
      candidate: candidate || null,
      error: error || null
    };
  });
  // 原报表新 → 旧；#96 要求旧 → 新（同日仅日期精度的行按此顺序重放）
  rows.reverse();
  return { headers, mapping: {}, rows, missingColumns };
}

/** Questrade 专有的候选行补充信息；#170 修正后的行经标准解析后同样需要。 */
function decorateCandidate(candidate, raw, symbolMapRequired) {
  candidate.marketCandidates = MARKET_CANDIDATES;
  // Questrade 的 Currency 是该行证券的交易币种：裸代码按此在 US / CA 资产中消歧
  candidate.listingCurrency = String(raw.currency || '').toUpperCase() || null;
  if (candidate.kind === 'trade' && (candidate.action === 'buy' || candidate.action === 'sell')) {
    const rate = exchangeRateOf(raw.description);
    if (rate) {
      // #173：跨币种成交的单价 / 佣金是资产币种，Currency 只是现金净额币种；listingCurrency 保留原值，资产解析时对此类行不据它限定
      candidate.reportFxRate = rate;
      candidate.pricesInAssetCurrency = true;
    }
  }
  if (candidate.kind === 'cash' && (candidate.action === 'cash_in' || candidate.action === 'cash_out')) {
    const beneficiaryKey = beneficiaryKeyOf(raw);
    if (beneficiaryKey) candidate.beneficiaryKey = beneficiaryKey;
  }
  const withholding = candidate.action === 'tax' ? withholdingOf(raw) : null;
  if (withholding) {
    candidate.withholdingKind = withholding.kind;
    candidate.withholdingSource = withholding.source;
  }
  if (fundingReasonPending(raw, candidate)) candidate.fundingReasonStatus = 'unconfirmed';
  // #186：RESP 转户。Transfers 类的无标的 TFO / TF6 现金是跨账户划转的一端；TF6 证券转入的账面成本须与转出成本互核
  const rawAction = String(raw.action || '').toUpperCase();
  if (candidate.kind === 'cash' && !String(raw.symbol || '').trim() && raw['activity type'] === 'Transfers') {
    if (rawAction === 'TFO' && candidate.action === 'cash_out') candidate.cashTransfer = 'out';
    if (rawAction === 'TF6' && candidate.action === 'cash_in') candidate.cashTransfer = 'in';
  }
  if (candidate.isTransfer && rawAction === 'TF6' && candidate.action === 'transfer_in') candidate.costCrossCheck = true;
  if (candidate.action === 'transfer_in') {
    // #173：日记账描述的换算依据「CNV@ 1.3700」，只作为与转出成本互相核对的证据（方向不猜，不直接换算成本）
    const cnv = /CNV@\s*([0-9]+(?:\.[0-9]+)?)/i.exec(raw.description || '');
    if (cnv && Number(cnv[1]) > 0) candidate.reportCnvRate = Number(cnv[1]);
  }
  const symbol = bareSymbol(raw.symbol);
  if (symbol && INTERNAL_CODE.test(symbol)) candidate.symbolMapRequired = 'INTERNAL_CODE';
  if (symbolMapRequired) candidate.symbolMapRequired = symbolMapRequired;
  return candidate;
}

module.exports = { parseQuestradeXlsx, decorateCandidate, normalizePackage, REQUIRED_HEADERS };
