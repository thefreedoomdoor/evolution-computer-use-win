// tests/procedureDiagnosis.test.ts
// A broken procedure should say which step failed AND, when the page still shows something close, what the agent
// probably meant ("did you mean…"). Run outcomes must survive a restart. Pure functions + a temp dir.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { nearestControl, failureWithHint, stepWanted, type Failure } from '../src/procedures/run.ts';
import { createProcedureLibrary } from '../src/procedures/library.ts';

const failure = (page: string, wanted?: string): Failure => ({
  ok: false, step: 2, action: '点 button「发送」', error: '页面上找不到 button「发送」', outwardDone: false, page, ...(wanted ? { wanted } : {}),
});
const PAGE = [
  '例子 · https://example.com/',
  '[1] button 发送消息',
  '[2] textbox 搜索',
  '[3] link 帮助',
].join('\n');

test('nearestControl finds the closest control name on the page', () => {
  assert.deepEqual(nearestControl(PAGE, '发送'), { ref: '1', role: 'button', name: '发送消息' });
});

test('nearestControl returns nothing when no control is close', () => {
  assert.equal(nearestControl(PAGE, '删除账号'), undefined);
  assert.equal(nearestControl(PAGE, ''), undefined);
});

test('failureWithHint appends a concrete did-you-mean to the failure', () => {
  const text = failureWithHint('bili/看未读', failure(PAGE), '发送');
  assert.match(text, /bili\/看未读 没跑通：第 2 步（点 button「发送」）页面上找不到 button「发送」。/);
  assert.match(text, /最接近的控件：\[1\] button 发送消息（这一步找的是「发送」）。$/);
});

test('no hint is added when the step already sent something outward (do not nudge a re-run)', () => {
  const outward: Failure = { ...failure(PAGE, '发送'), outwardDone: true };
  assert.doesNotMatch(failureWithHint('bili/看未读', outward, '发送'), /最接近的控件/);
});

test('no hint is added when nothing on the page is close', () => {
  assert.doesNotMatch(failureWithHint('x', failure(PAGE), '删除账号'), /最接近的控件/);
});

test('stepWanted reads the anchor name from a click, type-into, check and wait step', () => {
  assert.equal(stepWanted({ click: { name: '发送' } } as never), '发送');
  assert.equal(stepWanted({ type: { into: { name: '搜索框' }, text: 'x' } } as never), '搜索框');
  assert.equal(stepWanted({ check: { anchor: { name: '已发送' } } } as never), '已发送');
  assert.equal(stepWanted({ wait: { anchor: { name: '加载中' }, seconds: 5 } } as never), '加载中');
  assert.equal(stepWanted({ click: { x: 10, y: 20 } } as never), undefined, 'a pixel click names no control');
});

test('a run note survives a restart (persisted to disk)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proc-runs-'));
  try {
    const first = createProcedureLibrary(dir);
    first.note('bili/看未读', false, '第 2 步：页面上找不到 button「发送」');
    const second = createProcedureLibrary(dir);
    assert.deepEqual(second.lastRun('bili/看未读'), first.lastRun('bili/看未读'), 'a fresh library reads the same note back');
    assert.equal(second.lastRun('bili/看未读')!.ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('run notes are capped so the file cannot grow without bound', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proc-runs-'));
  try {
    const library = createProcedureLibrary(dir);
    for (let i = 0; i < 520; i++) library.note(`c/op${i}`, i % 2 === 0, `note ${i}`);
    const reloaded = createProcedureLibrary(dir);
    // The most recent 500 survive; the oldest 20 are dropped. Reading any kept one proves the cap did not break the file.
    assert.ok(reloaded.lastRun('c/op519'), 'the newest note is kept');
    assert.equal(reloaded.lastRun('c/op0'), undefined, 'the oldest notes are dropped');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
