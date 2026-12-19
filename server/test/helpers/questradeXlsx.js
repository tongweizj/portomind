// server/test/helpers/questradeXlsx.js
//
// Questrade 原格式 XLSX 的合成报表生成（不提交二进制；全部为虚构数据，仓库为 public）。
// 仿照原报表的包结构：x: 命名空间前缀、非 sheetN 的工作表文件名、绝对路径关系、全部单元格为字符串。

const JSZip = require('jszip');

const ACCOUNT_NO = '90000001';

const QT_HEADERS = ['Transaction Date', 'Settlement Date', 'Action', 'Symbol', 'Description', 'Quantity', 'Price',
  'Gross Amount', 'Commission', 'Net Amount', 'Currency', 'Account #', 'Activity Type', 'Account Type'];

const ZERO = { Quantity: '0.00000', Price: '0.00000000', 'Gross Amount': '0.00', Commission: '0.00' };

// 合成行（默认一笔加股买入）；日期按原报表写成「YYYY-MM-DD 12:00:00 AM」
function qtRow(row) {
  const base = {
    'Transaction Date': '2026-03-02', 'Settlement Date': '2026-03-03', Action: 'Buy', Symbol: 'SYNQ.TO',
    Description: 'SYNTHETIC CA EQUITY ETF WE ACTED AS AGENT', Quantity: '10.00000', Price: '20.00000000',
    'Gross Amount': '-200.00', Commission: '0.00', 'Net Amount': '-200.00', Currency: 'CAD',
    'Account #': ACCOUNT_NO, 'Activity Type': 'Trades', 'Account Type': 'Individual Margin'
  };
  const merged = { ...base, ...row };
  for (const key of ['Transaction Date', 'Settlement Date']) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(merged[key])) merged[key] = `${merged[key]} 12:00:00 AM`;
  }
  return merged;
}

function escapeXml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function columnName(index) {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

// 仿原报表包结构：BOM + x: 前缀命名空间、xl/worksheets/sheet.xml、绝对路径关系、t="str" 字符串单元格
async function questradeXlsx(rows, { sheetName = 'Activities', headers = QT_HEADERS } = {}) {
  const bom = '\uFEFF<?xml version="1.0" encoding="utf-8"?>';
  const ns = 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const records = [headers, ...rows.map(row => headers.map(header => row[header] ?? ''))];
  const sheetRows = records.map((cells, r) => `<x:row r="${r + 1}">${cells.map((value, c) => (value === ''
    ? ''
    : `<x:c r="${columnName(c)}${r + 1}" t="str"><x:v>${escapeXml(value)}</x:v></x:c>`)).join('')}</x:row>`).join('');
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `${bom}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml" /><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" /><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml" /><Override PartName="/xl/worksheets/sheet.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" /></Types>`);
  zip.file('_rels/.rels', `${bom}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/xl/workbook.xml" Id="R0000000000000001" /></Relationships>`);
  zip.file('xl/workbook.xml', `${bom}<x:workbook ${ns}><x:bookViews><x:workbookView /></x:bookViews><x:sheets><x:sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="R0000000000000002" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" /></x:sheets></x:workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `${bom}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="/xl/styles.xml" Id="rIdStyles" /><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet.xml" Id="R0000000000000002" /></Relationships>`);
  zip.file('xl/styles.xml', `${bom}<x:styleSheet ${ns} />`);
  zip.file('xl/worksheets/sheet.xml', `${bom}<x:worksheet ${ns}><x:sheetData>${sheetRows}</x:sheetData></x:worksheet>`);
  return (await zip.generateAsync({ type: 'nodebuffer' })).toString('base64');
}


module.exports = { ACCOUNT_NO, QT_HEADERS, ZERO, qtRow, questradeXlsx };
