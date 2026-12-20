// tests/sessionBanner.test.ts
// G4: the main-desktop banner while the agent works inside the child session.
// Covers the session banner words, the main-desktop sign payload, the per-action app update,
// and one show / one hide across the session lifetime (including failed starts).
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_APPEARANCE, bannerText, forgetAppearance, readAppearance } from '../src/appearance.ts';
import { createMainDesktopSign } from '../src/desktop/sessionBanner.ts';
import { createSessionDesktop, sessionAppLabel } from '../src/desktop/session.ts';
import { createComputerUse } from '../src/index.ts';

const settings = mkdtempSync(join(tmpdir(), 'evocu-session-banner-'));
process.env.EVOCU_APPEARANCE_FILE = join(settings, 'appearance.json');
forgetAppearance();
test.after(() => { rmSync(settings, { recursive: true, force: true }); delete process.env.EVOCU_APPEARANCE_FILE; forgetAppearance(); });

test('session banner words: default templates, task-only branch, custom override and legacy plain text', () => {
  forgetAppearance();
  assert.equal(bannerText('记事本', { mode: 'session' }), 'DSH 正在子会话中操作 记事本');
  assert.equal(bannerText(undefined, { mode: 'session', task: '整理文档' }), 'DSH 正在子会话中完成 整理文档');
  assert.equal(bannerText(undefined, { mode: 'session' }), 'DSH 正在子会话中操作');
  assert.equal(bannerText('微信'), 'DSH正在操作微信');
  writeFileSync(process.env.EVOCU_APPEARANCE_FILE!, JSON.stringify({ banner: { sessionText: '子会话：{app}', sessionTaskText: '子会话任务：{task}' } }));
  forgetAppearance();
  assert.equal(bannerText('记事本', { mode: 'session' }), '子会话：记事本');
  assert.equal(bannerText(undefined, { mode: 'session', task: '整理' }), '子会话任务：整理');
  writeFileSync(process.env.EVOCU_APPEARANCE_FILE!, JSON.stringify({ banner: { text: '旧文案 {app}' } }));
  forgetAppearance();
  assert.equal(bannerText('记事本', { mode: 'session' }), 'DSH 正在子会话中操作 记事本', 'an old appearance without the session keys falls back to the defaults');
  assert.equal(bannerText('记事本'), '旧文案 记事本');
  rmSync(process.env.EVOCU_APPEARANCE_FILE!, { force: true });
  forgetAppearance();
});

test('the main-desktop sign shows the session banner full-screen (hwnd:0) with the current appearance, hides with show:false, and a failure is a fault only', async () => {
  forgetAppearance();
  const calls: Array<[string, Record<string, unknown>]> = [];
  const faults: Array<string | undefined> = [];
  const sign = createMainDesktopSign({ call: async (op, args = {}) => { calls.push([op, args]); return {}; }, signFault: text => faults.push(text) });
  await sign(true, '记事本');
  const banner = readAppearance().banner;
  assert.deepEqual(calls[0], ['sign', { show: true, hwnd: 0, text: 'DSH 正在子会话中操作 记事本', hint: banner.hint, stop: banner.stop, stopped: banner.stopped, style: banner, glow: false }]);
  assert.equal(faults.at(-1), undefined);
  await sign(false);
  assert.deepEqual(calls[1], ['sign', { show: false }]);
  const failing = createMainDesktopSign({ call: async () => { throw new Error('the sign could not be drawn'); }, signFault: text => faults.push(text) });
  await failing(true, '记事本');
  assert.equal(faults.at(-1), '操作提示没能显示：the sign could not be drawn');
  await sign(true, undefined, '整理文档');
  assert.equal((calls.at(-1)![1] as { text: string }).text, 'DSH 正在子会话中完成 整理文档');
});

test('sessionAppLabel prefers the window title and falls back to the exe name', () => {
  assert.equal(sessionAppLabel({ title: ' 记账 - 记事本 ', exe: 'notepad.exe' }), '记账 - 记事本');
  assert.equal(sessionAppLabel({ title: '', exe: 'C:\\Windows\\System32\\notepad.exe' }), 'notepad');
  assert.equal(sessionAppLabel({}), undefined);
  assert.equal(sessionAppLabel(undefined), undefined);
});

function fakeHelper() {
  const windows = [
    { hwnd: 501, owner: 0, pid: 4242, exe: 'notepad.exe', title: '记账', minimized: false, width: 800, height: 600 },
    { hwnd: 502, owner: 0, pid: 4243, exe: 'WeChat.exe', title: '微信', minimized: false, width: 900, height: 700 },
  ];
  return {
    call: async (op: string, args: Record<string, unknown> = {}) => {
      if (op === 'windows') return { windows, foreground: 501 };
      if (op === 'shot') { writeFileSync(String(args.file), Buffer.from('shot-bytes')); return { width: 800, height: 600, clientWidth: 800, clientHeight: 600, left: 100, top: 50 }; }
      return {};
    },
    stop: () => {},
  };
}

test('inside the child session each action refreshes the banner with the window being operated, and the turn-end hide is ignored', async () => {
  const signs: Array<[boolean, string | undefined, string | undefined]> = [];
  const s = createSessionDesktop({
    helper: fakeHelper(),
    sessionId: 7,
    lingerMs: 10,
    sign: async (show, app, task) => { signs.push([show, app, task]); },
  });
  await s.act({ action: 'shot', app: '记账' });
  assert.ok(signs.length >= 1);
  assert.ok(signs.every(([show]) => show === true), 'the turn-end hide must not flash the session banner off');
  assert.equal(signs.at(-1)![1], '记账', 'the banner names the window once the action has chosen it');
  await s.act({ action: 'shot', app: '微信' });
  assert.equal(signs.at(-1)![1], '微信');
  await new Promise<void>(resolve => setTimeout(resolve, 30));
  assert.ok(signs.every(([show]) => show === true), 'linger timer hide is ignored in session mode');
});

function sessionFakes(options: { connectError?: Error } = {}) {
  const calls = { connect: 0, disconnect: 0, dispose: 0 };
  const host = {
    connect: async () => { calls.connect++; if (options.connectError) throw options.connectError; return { childSessionId: 4242, credentialLevel: 'basic', termServiceProcessId: 7, reused: false }; },
    disconnect: async () => { calls.disconnect++; },
    dispose: () => { calls.dispose++; },
    preview: async () => ({}), status: () => ({}), getSnapshot: () => ({}), onEvent: () => () => {},
  };
  const windows = [{ hwnd: 501, owner: 0, pid: 4242, exe: 'notepad.exe', title: '记事本', minimized: false, width: 800, height: 600 }];
  const lineHandlers: Array<(line: string) => void> = [];
  const link = {
    write(text: string) {
      const request = JSON.parse(text) as { id?: number; op?: string; args?: Record<string, unknown> };
      if (typeof request.id !== 'number') return;
      let data: Record<string, unknown> = {};
      if (request.op === 'windows') data = { windows, foreground: 501 };
      if (request.op === 'shot') { writeFileSync(String(request.args?.file), Buffer.from('shot-bytes')); data = { width: 800, height: 600, clientWidth: 800, clientHeight: 600, left: 100, top: 50 }; }
      if (request.op === 'uia') data = { uia: { name: '记事本', count: 0, truncated: false, elements: [] } };
      queueMicrotask(() => { for (const handler of lineHandlers) handler(JSON.stringify({ id: request.id, data })); });
    },
    end() {},
    onClose() {},
    onLine(handler: (line: string) => void) { lineHandlers.push(handler); return () => { const at = lineHandlers.indexOf(handler); if (at >= 0) lineHandlers.splice(at, 1); }; },
  };
  const delivery = { ok: true, tier: 'self', elevated: false, pid: 1, errorCode: '', message: '', attempts: [], hello: true, pipeName: 'p', helloKey: 'k', stageDir: '', link };
  const tracker = { recordSession() {}, clearSession() {}, cleanupOrphanedSessions() { return []; } };
  return { calls, host, delivery, tracker };
}

function makeComputer(t: TestContext, extra: Record<string, unknown> = {}, hostOptions: { connectError?: Error } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-session-banner-int-'));
  const beforeAudit = process.env.EVOCU_AUDIT_DIR;
  process.env.EVOCU_AUDIT_DIR = join(dataDir, 'audit');
  t.after(() => {
    if (beforeAudit === undefined) delete process.env.EVOCU_AUDIT_DIR; else process.env.EVOCU_AUDIT_DIR = beforeAudit;
    rmSync(dataDir, { recursive: true, force: true });
  });
  const fakes = sessionFakes(hostOptions);
  const signs: Array<{ show: boolean; app?: string; task?: string }> = [];
  const computer = createComputerUse({
    dataDir, browser: { run: async () => '', scratch: async () => '', show: async () => {}, status: () => ({ state: 'stopped', binary: 'msedge.exe' }), stop() {} } as never,
    platform: 'win32', inbox: false,
    desktopDriver: () => ({ call: async () => ({}), running: () => true, stop: () => {} }),
    sessionHost: fakes.host as never,
    sessionDeliver: async () => fakes.delivery as never,
    sessionTracker: fakes.tracker as never,
    sessionSign: async (show: boolean, app?: string, task?: string) => { signs.push({ show, app, task }); },
    ...extra,
  } as never);
  t.after(() => { computer.stop(); });
  return { computer, fakes, signs, dataDir };
}

test('switching to session mode shows no banner; the first real action shows it and stopping hides it exactly once', async (t) => {
  const { computer, signs } = makeComputer(t);
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(started.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(signs.length, 0, 'switching to session mode alone must not show the banner');
  await computer.call('desktop', { action: 'shot', app: '记事本' });
  assert.ok(signs.some(sign => sign.show), 'the first real action shows the banner');
  await computer.call('desktop_mode', { mode: 'off' });
  assert.deepEqual(signs.at(-1), { show: false, app: undefined, task: undefined });
  await computer.call('desktop_mode', { mode: 'off' });
  assert.equal(signs.filter(sign => !sign.show).length, 1, 'a second off never hides twice');
});

test('a session action updates the banner with the window being operated', async (t) => {
  const { computer, signs } = makeComputer(t);
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  await computer.call('desktop', { action: 'shot', app: '记事本' });
  const shown = signs.filter(sign => sign.show);
  assert.ok(shown.length >= 2);
  assert.equal(shown.at(-1)!.app, '记事本');
  assert.equal(bannerText(shown.at(-1)!.app, { mode: 'session', task: shown.at(-1)!.task }), 'DSH 正在子会话中操作 记事本');
});

test('a failed session start leaves no banner behind and never shows one', async (t) => {
  const { computer, signs, fakes } = makeComputer(t, {}, { connectError: new Error('子会话宿主没连上') });
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(started.text, '没能切换：子会话宿主没连上');
  assert.equal(computer.desktopMode(), 'off');
  assert.equal(fakes.calls.connect, 1);
  assert.deepEqual(signs, []);
});

test('a start that succeeds and then fails on tools-changed leaves no banner behind', async (t) => {
  const { computer, signs } = makeComputer(t, { onToolsChanged: () => { if (computer.desktopMode() === 'session') throw new Error('tools changed listener broke'); } });
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.match(started.text, /tools changed listener broke/);
  assert.deepEqual(signs, [], 'nothing was shown, so there is nothing to hide');
});

test('the sub-session banner asks for the capsule only: windowless sign glow is off while the helper default stays on', () => {
  const source = readFileSync(new URL('../src/desktop/win32.ps1', import.meta.url), 'utf8');
  assert.match(source, /static bool showGlow = true;/);
  assert.match(source, /public static void Show\(long hwnd, string who, string help, string stop, string stopped, string styleJson, bool withGlow\)/);
  assert.match(source, /glow\.TopMost = target == IntPtr\.Zero && showGlow;/);
  assert.match(source, /\$withGlow = \$true\n\s*if \(\$null -ne \$a\.glow\) \{ \$withGlow = \[bool\]\$a\.glow \}/);
  assert.match(source, /if \(!showGlow\) \{ glow\.Hide\(\); glowAt = Rectangle\.Empty; \}/);
});
