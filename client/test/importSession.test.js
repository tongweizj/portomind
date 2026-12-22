// #194：导入批次的纯展示逻辑（状态文案、请求 / 响应形状、进度）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROW_STATUS_LABELS, STATUS_COUNT_ORDER, decisionsPatchOf, describeCommit, hydrateFromSession, progressOf,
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
