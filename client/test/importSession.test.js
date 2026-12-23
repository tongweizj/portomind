// #194：导入批次的纯展示逻辑（状态文案、请求 / 响应形状、进度）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROW_STATUS_LABELS, STATUS_COUNT_ORDER, decisionsPatchOf, describeCommit, effectiveBatchFormat, hydrateFromSession, progressOf,
} from '../src/utils/importSession.js';

test('服务端的每个逐行状态都有中文文案与展示顺序', () => {
  const serverStatuses = ['written', 'duplicate', 'skipped', 'staged', 'needs_review', 'error', 'ready', 'approved_pending'];
  for (const status of serverStatuses) assert.ok(ROW_STATUS_LABELS[status], status);
  assert.deepEqual([...STATUS_COUNT_ORDER].sort(), [...serverStatuses].sort());
});

test('decisionsPatchOf：清空时区与修正文件时显式清除，修正文件按服务端形状回传', () => {
  const cleared = decisionsPatchOf({ resolutions: { a: { action: 'skip' } }, symbolMap: {}, timeZone: '', mapping: null, corrections: null });
  assert.equal(cleared.timeZone, '');
  assert.equal(cleared.corrections, null);
  assert.equal(cleared.partial, true);
  assert.ok(!('mapping' in cleared));
  const withFix = decisionsPatchOf({ corrections: { name: 'fix.csv', text: 'a,b' } });
  assert.deepEqual(withFix.corrections, { name: 'fix.csv', encoding: 'text', content: 'a,b' });
});

test('hydrateFromSession：重开批次恢复决议，原文件只保留文件名', () => {
  const state = hydrateFromSession({
    format: 'questrade', fileName: 'Activities.xlsx',
    decisions: { resolutions: { k: { action: 'add' } }, symbolMap: { 'X@CAD': 'X.TO' }, timeZone: 'America/Toronto', corrections: { name: 'f.csv', content: 'c' } },
    preview: { mapping: { 0: 'symbol' } },
  });
  assert.equal(state.fileName, 'Activities.xlsx');
  assert.deepEqual(state.resolutions, { k: { action: 'add' } });
  assert.equal(state.timeZone, 'America/Toronto');
  assert.deepEqual(state.corrections, { name: 'f.csv', text: 'c' });
  assert.deepEqual(state.mapping, { 0: 'symbol' });
  const empty = hydrateFromSession({ format: 'standard', preview: {} });
  assert.deepEqual([empty.resolutions, empty.symbolMap, empty.corrections, empty.mapping], [{}, {}, null, null]);
});

test('progressOf：未确认为 null；有余项时不算完成', () => {
  assert.equal(progressOf({ progress: null }), null);
  const mid = progressOf({ progress: { total: 600, written: 500, remaining: 100, needsRecheck: 0 } });
  assert.equal(mid.percent, 83);
  assert.equal(mid.done, false);
  assert.equal(progressOf({ progress: { total: 3, written: 2, remaining: 0, needsRecheck: 1 } }).done, false);
  assert.equal(progressOf({ progress: { total: 3, written: 3, remaining: 0, needsRecheck: 0 } }).done, true);
});

test('describeCommit：中断时提示已写入不重复并给出续办入口', () => {
  assert.equal(describeCommit(null), null);
  assert.match(describeCommit({ written: { added: 500, updated: 0, staged: 0, chunks: 1 }, interrupted: { message: 'lost' } }), /写入中断（lost）.*继续写入/);
  assert.doesNotMatch(describeCommit({ written: { added: 2, updated: 0, staged: 0, chunks: 1 }, interrupted: null }), /中断/);
});

// #195 映射依据与失效原因的展示
import { canDeclareCrossCurrency, evidenceText, invalidationReasonText, mappingPayloadOf, mappingSourceText } from '../src/utils/importSession.js';

test('evidenceText / mappingSourceText：来源与凭据可回查，缺依据如实显示', () => {
  assert.equal(evidenceText({ source: 'statement', reference: '2021-11 月结单', note: '代码与币种一致' }), '月结单 · 2021-11 月结单（代码与币种一致）');
  assert.equal(evidenceText(null), '无依据记录');
  const row = { symbolMapKey: 'Z000001@USD', candidate: { mappedFrom: 'Z000001' }, symbolMapSource: { type: 'verified', assetSymbol: 'SYNU.US', evidence: { source: 'manual', reference: 'B' } } };
  assert.equal(mappingSourceText(row), '已核实映射 Z000001 → SYNU.US；依据 人工核实 · B');
  assert.equal(mappingSourceText({ symbolMapSource: null }), null);
});

test('invalidationReasonText 区分映射与期初', () => {
  assert.match(invalidationReasonText('symbol-mapping-saved'), /映射/);
  assert.match(invalidationReasonText('symbol-mapping-removed'), /删除/);
  assert.match(invalidationReasonText('opening-revision-2-active'), /期初/);
  assert.match(invalidationReasonText('opening-changed-since-approval'), /期初/);
  assert.equal(invalidationReasonText('x'), '账本或设置已变化');
});

test('mappingPayloadOf：依据去空白，空备注不带', () => {
  assert.deepEqual(mappingPayloadOf({ format: 'questrade', key: 'Z1@USD', assetSymbol: 'SYNU.US', source: 'statement', reference: ' 月结单 ', note: ' ' }),
    { format: 'questrade', key: 'Z1@USD', assetSymbol: 'SYNU.US', evidence: { source: 'statement', reference: '月结单' } });
});

// #220：已有批次的映射格式只认服务端批次视图；页面所选格式不得改写
test('effectiveBatchFormat：已有批次用服务端格式，视图未取得或属于别的批次时暂停（null）', () => {
  const view = { sessionId: 's1', format: 'questrade' };
  assert.equal(effectiveBatchFormat({ sessionId: 's1', sessionView: view, selectedFormat: 'standard' }), 'questrade');
  assert.equal(effectiveBatchFormat({ sessionId: 's1', sessionView: null, selectedFormat: 'questrade' }), null);
  assert.equal(effectiveBatchFormat({ sessionId: 's2', sessionView: view, selectedFormat: 'questrade' }), null);
  assert.equal(effectiveBatchFormat({ sessionId: 's1', sessionView: { sessionId: 's1' }, selectedFormat: 'standard' }), null);
  // 开始新批次（无批次号）才使用页面所选的受支持格式
  assert.equal(effectiveBatchFormat({ sessionId: null, sessionView: null, selectedFormat: 'standard' }), 'standard');
});

test('跨币种声明（#224）：只在键币种与资产币种不同时可声明，勾选才随请求提交', () => {
  assert.equal(canDeclareCrossCurrency('G000001@CAD', 'USD'), true);
  assert.equal(canDeclareCrossCurrency('G000001@USD', 'USD'), false);
  assert.equal(canDeclareCrossCurrency('G000001', 'USD'), false);
  const form = { format: 'questrade', key: 'G000001@CAD', assetSymbol: 'SYNU.US', source: 'statement', reference: '结单' };
  assert.equal(mappingPayloadOf({ ...form, crossCurrency: true }).crossCurrency, true);
  assert.equal('crossCurrency' in mappingPayloadOf({ ...form, crossCurrency: false }), false);
});
