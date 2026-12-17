// tests/sessionContainerWiring.test.ts
// W0-Integrator integration coverage: session is a first-class mode in the tool contract, routing advice and CLI,
// while Phase 0 switching to it is honestly reported as not connected yet.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createComputerUse } from '../src/index.ts';
import { createAudit } from '../src/audit.ts';
import { DEFAULT_APPEARANCE, forgetAppearance } from '../src/appearance.ts';
import { inspectWindow, type InspectIO } from '../src/desktop/inspect.ts';
import type { Listed } from '../src/desktop/desktop.ts';
import { archiveTraceSegment, readTraceFile } from '../src/trace/archive.ts';
import { auditRecordToLine } from '../src/trace/codec.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const browser = () => ({
  run: async () => '', scratch: async () => '', show: async () => {},
  status: () => ({ state: 'stopped' as const, binary: 'msedge.exe' }), stop() {},
});

function computerHarness(t: test.TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'session-wiring-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let drivers = 0;
  const computer = createComputerUse({
    dataDir, browser: browser() as never, platform: 'win32', inbox: false,
    desktopDriver: () => { drivers++; return { call: async () => ({}), running: () => true, stop: () => {} }; },
    foregroundDriver: () => { drivers++; return { call: async () => ({}), running: () => true, stop: () => {}, start: async () => {} }; },
  });
  t.after(() => computer.stop());
  return { computer, drivers: () => drivers };
}

test('desktop_mode offers session among four modes and gates the first switch behind confirm', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'session-wiring-live-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let disposed = 0;
  const host = {
    connect: async () => ({ childSessionId: 4242, credentialLevel: 'basic', termServiceProcessId: 1, reused: false }),
    disconnect: async () => {}, dispose: () => { disposed++; }, preview: async () => ({}), status: () => ({}),
    getSnapshot: () => ({}), onEvent: () => () => {},
  };
  const link = { write() {}, end() {}, onClose() {}, onLine: () => () => {} };
  const computer = createComputerUse({
    dataDir, browser: browser() as never, platform: 'win32', inbox: false,
    sessionHost: host as never,
    sessionDeliver: async () => ({ ok: true, tier: 'self', elevated: false, pid: 1, errorCode: '', message: '', attempts: [], hello: true, pipeName: 'p', helloKey: 'k', stageDir: '', link } as never),
  });
  t.after(() => computer.stop());
  const description = computer.tools().find(tool => tool.name === 'desktop_mode')!.description;
  assert.match(description, /｜session（子会话：/);
  assert.match(description, /首次切到 session 也要先问用户同不同意/);
  const blocked = await computer.call('desktop_mode', { mode: 'session' });
  assert.equal(blocked.text, '还没有切换：session 模式在独立的子会话容器里用真实输入，不占主桌面键鼠，首次开启要先问用户同不同意（会走管理员授权），同意了再带 confirm: true 调用。');
  assert.equal(computer.desktopMode(), 'off');
  const done = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(done.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(await computer.setDesktopMode('session'), undefined);
  computer.stop();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(disposed > 0, true);
});

const win = (hwnd: number, exe: string, title: string, extra: Partial<Listed> = {}): Listed =>
  ({ hwnd, owner: 0, pid: hwnd, exe, title, minimized: false, width: 800, height: 600, ...extra });

function inspectIO(windows: Listed[], className: string, elements: Record<string, unknown>[] = [], extra: Partial<InspectIO> = {}): InspectIO {
  return {
    windows: async () => windows,
    call: async op => op === 'class' ? { className } : op === 'uia' ? { elements } : {},
    ...extra,
  };
}

test('inspect_window routes blocked windows to session in background mode and to in-session input in session mode', async () => {
  const game = win(1, 'game.exe', 'Game Window');
  const background = await inspectWindow({}, inspectIO([game], 'UnityWndClass'));
  assert.match(background, /优先请用户同意切到 session 模式：desktop_mode\(mode="session", confirm=true\)/);
  assert.match(background, /只有任务依赖主桌面已开的窗口、或子会话不可用时，才请用户同意切到前台模式/);
  const session = await inspectWindow({}, inspectIO([game], 'UnityWndClass', [], { mode: () => 'session' }));
  assert.match(session, /现在是 session 模式：子会话里直接用 shot\/click\/type\/press（子会话内 SendInput）操作，可配 batch 批量/);
  assert.doesNotMatch(session, /优先请用户同意切到 session 模式/);
  const foreground = await inspectWindow({ mode: 'foreground' }, inspectIO([game], 'UnityWndClass'));
  assert.match(foreground, /现在是前台模式：用整个屏幕的 shot\/click\/type\/press 操作/);
});

test('inspect_window flags elevated and REAL_INPUT_ONLY windows for the session route', async () => {
  const elevatedWindow = win(2, 'admin.exe', 'Admin Tool');
  const elevated = await inspectWindow({}, inspectIO([elevatedWindow], 'Custom', [{ name: 'OK' }], { elevated: entry => entry.hwnd === 2 }));
  assert.match(elevated, /管理员权限程序（elevated）/);
  assert.match(elevated, /优先请用户同意切到 session 模式/);
  assert.match(elevated, /可访问程序/);
  const electron = win(3, 'chat.exe', 'Chat');
  const realInput = await inspectWindow({}, inspectIO([electron], 'Chrome_WidgetWin_1', [{ name: 'OK' }]));
  assert.match(realInput, /REAL_INPUT_ONLY（Chromium\/Electron\/Edge）/);
  assert.match(realInput, /优先请用户同意切到 session 模式/);
});

function tempAudit(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'session-trace-export-'));
  const home = mkdtempSync(join(tmpdir(), 'session-trace-settings-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const saved = { audit: process.env.EVOCU_AUDIT_DIR, appearance: process.env.EVOCU_APPEARANCE_FILE, activity: process.env.EVOCU_ACTIVITY_FILE };
  const appearanceFile = join(home, 'appearance.json');
  writeFileSync(appearanceFile, JSON.stringify({ auditLog: DEFAULT_APPEARANCE.auditLog }), 'utf8');
  process.env.EVOCU_AUDIT_DIR = root;
  process.env.EVOCU_APPEARANCE_FILE = appearanceFile;
  process.env.EVOCU_ACTIVITY_FILE = join(home, 'activity.json');
  forgetAppearance();
  t.after(() => {
    if (saved.audit === undefined) delete process.env.EVOCU_AUDIT_DIR; else process.env.EVOCU_AUDIT_DIR = saved.audit;
    if (saved.appearance === undefined) delete process.env.EVOCU_APPEARANCE_FILE; else process.env.EVOCU_APPEARANCE_FILE = saved.appearance;
    if (saved.activity === undefined) delete process.env.EVOCU_ACTIVITY_FILE; else process.env.EVOCU_ACTIVITY_FILE = saved.activity;
    forgetAppearance();
  });
  return root;
}

const exportRun = (root: string, args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', CLI, 'trace', 'export', ...args], {
  encoding: 'utf8', timeout: 30000, env: { ...process.env, EVOCU_AUDIT_DIR: root, EVOLUTION_CU_NO_AUTO_INIT: '1' },
});

test('audit writes a trace segment that trace export restores as jsonl and md, including after gzip archive', async t => {
  const root = tempAudit(t);
  const at = new Date(2026, 10, 24, 13, 2, 11, 482);
  const audit = createAudit({ dir: root, session: 'session-w0', turn: 2 });
  audit.record({ at, tool: 'desktop', action: 'click', app: 'notepad', exe: 'notepad.exe', title: '无标题 - 记事本', x: 10, y: 20, ok: true, result: '已点击', reason: '导出测试', seconds: 0.1 });
  audit.close();
  const names = readdirSync(root).filter(name => name.startsWith('trace-2026-11-24.'));
  assert.equal(names.length, 1);
  assert.match(names[0], /^trace-2026-11-24\.1\.trc$/);
  const segment = join(root, names[0]);
  const [record] = readTraceFile(segment);
  assert.equal(record.session, 'session-w0');
  assert.equal(record.turn, 2);
  assert.equal(record.action, 'click');
  const jsonl = exportRun(root, ['--date', '2026-11-24', '--format', 'jsonl']);
  assert.equal(jsonl.status, 0, jsonl.stderr);
  assert.equal(jsonl.stdout, auditRecordToLine(record) + '\n');
  const md = exportRun(root, ['--date', '2026-11-24', '--format', 'md']);
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /^# 审计回放 2026-11-24\n/);
  assert.match(md.stdout, /共 1 步。/);
  assert.match(md.stdout, /## 1\. .* · click · notepad/);
  const archived = archiveTraceSegment(segment);
  assert.equal(archived.steps, 1);
  assert.equal(existsSync(segment), false);
  assert.equal(existsSync(archived.gzipPath), true);
  const gzip = exportRun(root, ['--date', '2026-11-24']);
  assert.equal(gzip.status, 0, gzip.stderr);
  assert.equal(gzip.stdout, auditRecordToLine(record) + '\n');
});

test('trace export still includes a legacy audit-YYYY-MM-DD.jsonl day', async t => {
  const root = tempAudit(t);
  const record = { at: '2026-11-23T09:08:07.000+08:00', session: 'old', turn: 0, tool: 'desktop', action: 'shot', app: '', exe: '', title: '', x: null, y: null, x2: null, y2: null, double: false, right: false, key: '', modifiers: [], text: '', direction: '', seconds: 0, ok: true, result: 'ok', reason: '', shot: '' };
  writeFileSync(join(root, 'audit-2026-11-23.jsonl'), auditRecordToLine(record) + '\n', 'utf8');
  const out = exportRun(root, ['--date', '2026-11-23']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, auditRecordToLine(record) + '\n');
});