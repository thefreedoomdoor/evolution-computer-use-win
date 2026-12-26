// tests/documentViewerFallback.test.ts
// 文档打开：系统没有默认程序（assoc 无 executable）时调用内置 viewer，并在结果里带 warning。
// 全部用假 driver + 临时文件，不弹窗、不联网。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesktop, DOCUMENT_VIEWER_SCRIPT } from '../src/desktop/desktop.ts';

type Args = Record<string, unknown>;
interface W { hwnd: number; owner: number; pid: number; exe: string; title: string; minimized: boolean; width: number; height: number }
const win = (hwnd: number, title: string, pid = 1): W => ({ hwnd, owner: 0, pid, exe: 'doc', title, minimized: false, width: 800, height: 600 });

const roots: string[] = [];
test.after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

function setup(options: { assocExecutable?: string; assocThrows?: boolean; viewerOpensWindow?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'evocu-docviewer-'));
  roots.push(root);
  const file = join(root, '报告.txt');
  writeFileSync(file, 'hello document');
  const windows: W[] = [win(100, 'DSH Host', 1)];
  const calls: [string, Args][] = [];
  let shots = 0;
  const answers: Record<string, (args: Args) => unknown> = {
    windows: () => ({ windows: windows.map(entry => ({ ...entry })), foreground: 100 }),
    shot: args => { writeFileSync(String(args.file), `png${++shots}`); return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1280 }; },
    assoc: () => {
      if (options.assocThrows) throw new Error('assoc 查询失败');
      return { executable: options.assocExecutable ?? '' };
    },
    viewer: args => {
      if (options.viewerOpensWindow !== false) windows.push(win(9001, `Evolution CU Viewer - ${String(args.file)}`, 99));
      return {};
    },
    openfile: () => { windows.push(win(9002, '打开的文档', 98)); return {}; },
    class: () => ({ className: 'Notepad' }),
    cursor: () => ({ cursor: [0, 0] }),
    apps: () => ({ apps: [] }),
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args) as Record<string, unknown>; } };
  const desktop = createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 30 });
  return { root, file, windows, calls, desktop, ops: () => calls.map(([op]) => op) };
}

test('a document with no associated program is opened by the bundled viewer and carries a warning', async () => {
  const s = setup({ assocExecutable: '' });
  const result = await s.desktop.act({ action: 'open', file: s.file });

  assert.equal(result.warning, `系统没有为 ${s.file} 关联默认程序；已用插件内置查看器完成打开/关闭。`);
  assert.ok(result.text.includes(`系统没有为 ${s.file} 关联默认程序（warning），已用插件内置查看器打开（窗口：Evolution CU Viewer - ${s.file}）；看截图确认。`));
  assert.ok(result.text.includes('文档 的截图附在结果里'));
  assert.equal(s.ops().includes('openfile'), false, 'must not try the default program after assoc says none');

  const viewer = s.calls.find(([op]) => op === 'viewer');
  assert.ok(viewer, 'viewer is called');
  assert.equal(viewer[1].file, s.file);
  assert.equal(viewer[1].script, DOCUMENT_VIEWER_SCRIPT);
  assert.equal(viewer[1].title, `Evolution CU Viewer - ${s.file}`);
  assert.equal(s.calls.find(([op]) => op === 'assoc')?.[1].file, s.file);
  assert.ok(s.windows.some(entry => entry.title === `Evolution CU Viewer - ${s.file}`), 'the viewer window was adopted');
});

test('a document with a default program uses openfile and has no warning', async () => {
  const s = setup({ assocExecutable: 'notepad.exe' });
  const result = await s.desktop.act({ action: 'open', file: s.file });

  assert.equal(result.warning, undefined);
  assert.equal(s.ops().includes('viewer'), false);
  assert.ok(s.ops().includes('openfile'));
  assert.ok(result.text.includes(`已用默认程序打开 ${s.file}（窗口：打开的文档）；看截图确认。`));
});

test('an assoc failure also falls back to the bundled viewer', async () => {
  const s = setup({ assocThrows: true });
  const result = await s.desktop.act({ action: 'open', file: s.file });
  assert.ok(s.ops().includes('viewer'));
  assert.ok(result.warning);
  assert.equal(result.warning, `系统没有为 ${s.file} 关联默认程序；已用插件内置查看器完成打开/关闭。`);
});

test('the viewer path fails clearly when no viewer window appears', async () => {
  const s = setup({ viewerOpensWindow: false });
  await assert.rejects(s.desktop.act({ action: 'open', file: s.file }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, `用内置查看器打开了 ${s.file}，但 0.03 秒内没有出现窗口`);
    return true;
  });
});

test('a missing document is rejected before any helper call', async () => {
  const s = setup();
  const missing = join(s.root, 'nope.txt');
  await assert.rejects(s.desktop.act({ action: 'open', file: missing }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, `要打开的文档不存在：${missing}`);
    return true;
  });
  assert.deepEqual(s.calls, []);
});
