import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIVITY_IDLE_MS, ACTIVITY_LINGER_MS, activityVisible } from '../src/desktop/overlay.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string): string => readFileSync(join(ROOT, relative), 'utf8');
const PS1 = read('scripts/windows-takeover.ps1');
const HOST = read('scripts/windows-takeover.cs');
const OVERLAY = read('src/desktop/overlay.ts');

// 浮窗真正的绘制宿主是 windows-takeover.cs；windows-takeover.ps1 只是加载器（把 .cs 交给
// Add-Type 或预编译 DLL）。所以 TopMost/SetWindowPos 断言读 .cs，.ps1 只断言它纯 ASCII、
// 加载 .cs，并且两个文件都不出现会抢焦点的调用。
test('takeover loader stays ASCII and loads the WinForms host without activating windows', () => {
  assert.equal(/^[\x00-\x7F]*$/.test(PS1.replace(/^\uFEFF/, '')), true);
  assert.ok(PS1.includes("Join-Path $PSScriptRoot 'windows-takeover.cs'"));
  for (const source of [PS1, HOST]) {
    assert.doesNotMatch(source, /\bActivate\s*\(/);
    assert.doesNotMatch(source, /\bSetForegroundWindow\b/);
    assert.doesNotMatch(source, /\bSetFocus\s*\(/);
  }
});

test('progress window is created TopMost and shows without activation', () => {
  assert.ok(HOST.includes('      ShowInTaskbar=false;TopMost=true;StartPosition=FormStartPosition.Manual;'));
  assert.ok(HOST.includes('    protected override bool ShowWithoutActivation {get{return true;}}'));
});

test('EnsureTopMost re-asserts HWND_TOPMOST without moving, resizing or activating', () => {
  const declaration = '    internal static void EnsureTopMost(IntPtr window) { SetWindowPos(window,new IntPtr(-1),0,0,0,0,0x213); }';
  assert.ok(HOST.includes(declaration));
  const match = /SetWindowPos\(window,new IntPtr\(-1\),0,0,0,0,(0x[0-9A-Fa-f]+)\)/.exec(HOST);
  assert.ok(match, 'EnsureTopMost must call SetWindowPos with HWND_TOPMOST (-1)');
  const flags = Number(match[1]);
  // SWP_NOSIZE(0x1)|SWP_NOMOVE(0x2)|SWP_NOACTIVATE(0x10)|SWP_NOOWNERZORDER(0x200)。
  // 不能带 SWP_NOZORDER(0x4)，否则 SetWindowPos 根本不会重排 Z 序。
  assert.equal(flags & 0x1, 0x1);
  assert.equal(flags & 0x2, 0x2);
  assert.equal(flags & 0x10, 0x10);
  assert.equal(flags & 0x4, 0, 'must not pass SWP_NOZORDER');
  assert.ok(HOST.includes('internal static void KeepOnTop(IntPtr window) { EnsureTopMost(window); }'));
});

test('the timer re-asserts topmost on a 500ms cadence regardless of armed or paused', () => {
  assert.ok(HOST.includes('    DateTime nextOverlayTopMost=DateTime.MinValue;'));
  assert.ok(HOST.includes('        AuditFollow();\n        EnsureOverlayTopMost(false);'));
  assert.ok(HOST.includes('      if (!force && DateTime.UtcNow < nextOverlayTopMost) return;'));
  assert.ok(HOST.includes('      nextOverlayTopMost = DateTime.UtcNow.AddMilliseconds(500);'));
  assert.ok(HOST.includes('      if (progress != null && !progress.IsDisposed && progress.IsHandleCreated) Native.EnsureTopMost(progress.Handle);'));
  assert.ok(HOST.includes('      if (audit != null && !audit.IsDisposed && audit.IsHandleCreated) Native.EnsureTopMost(audit.Handle);'));
  // 调用点在 timer.Tick 里、在 armed/paused 相关的任何处理之前，不依赖输入是否武装。
  const tickAt = HOST.indexOf('      timer.Tick += delegate {');
  const callAt = HOST.indexOf('        EnsureOverlayTopMost(false);');
  const armedAt = HOST.indexOf('if(armed&&!paused)RefreshDisplays(false);');
  assert.ok(tickAt >= 0 && callAt > tickAt && armedAt > callAt);
});

test('progress.Show immediately re-asserts topmost after SyncAudit', () => {
  assert.ok(HOST.includes('            if(fresh||(enabled&&!progress.Visible))progress.Show();\n            SyncAudit(settings);\n            EnsureOverlayTopMost(true);'));
});

test('progress window keeps the capture-exclusion display affinity rule and disables DWM transitions', () => {
  assert.ok(HOST.includes('internal static bool ApplyDisplayAffinity(Form window, bool visible){if(window==null||!window.IsHandleCreated)return true;bool ok=SetWindowDisplayAffinity(window.Handle,visible?0u:0x11u);if(!ok&&!visible&&window.Visible)window.Hide();return ok;}'));
  assert.ok(HOST.includes('internal static void DisableTransitions(Form window){if(window==null||!window.IsHandleCreated)return;int on=1;try{DwmSetWindowAttribute(window.Handle,3,ref on,4);}catch{}}'));
  assert.ok(HOST.includes('    protected override void OnHandleCreated(EventArgs e){base.OnHandleCreated(e);RefreshDpi();Native.DisableTransitions(this);Native.ApplyDisplayAffinity(this,remoteVisible);}'));
});

test('full-screen capture fallback synchronizes hide/DwmFlush/restore across Sign and takeover overlays', () => {
  const win32 = read('src/desktop/win32.ps1');
  assert.ok(win32.includes('public static void HideForCapture()'));
  assert.ok(win32.includes('public static void RestoreAfterCapture()'));
  assert.ok(win32.includes('Local\\\\EVO-CU-HIDE-OVERLAYS-ACK'));
  assert.ok(win32.includes('EVOCU_FORCE_HIDE_OVERLAYS'));
  assert.ok(win32.includes('DwmFlush()'));
  assert.ok(HOST.includes('Local\\\\EVO-CU-HIDE-OVERLAYS'));
  assert.ok(HOST.includes('Local\\\\EVO-CU-SHOW-OVERLAYS'));
  assert.ok(HOST.includes('void HideAllForCapture()'));
  assert.ok(HOST.includes('void RestoreAllAfterCapture()'));
});

test('overlay thresholds mirror the writer: 30s idle, 20s linger', () => {
  assert.equal(ACTIVITY_IDLE_MS, 30_000);
  assert.equal(ACTIVITY_LINGER_MS, 20_000);
  const writer = read('plugin/lib/activity.mjs');
  assert.ok(writer.includes('export const LINGER_MS = 20000;'));
  assert.ok(writer.includes('export const IDLE_MS = 30000;'));
});

test('fake clock: a fresh active turn shows and auto-disables at exactly 30s without an update', () => {
  const T0 = 1_800_000_000_000;
  const activity = { active: true, updatedAt: T0 };
  assert.equal(activityVisible(activity, T0, 0), true);
  for (let elapsed = 1_000; elapsed < ACTIVITY_IDLE_MS; elapsed += 1_000) {
    assert.equal(activityVisible(activity, T0 + elapsed, 0), true);
  }
  assert.equal(activityVisible(activity, T0 + ACTIVITY_IDLE_MS - 1, 0), true);
  assert.equal(activityVisible(activity, T0 + ACTIVITY_IDLE_MS, 0), false);
});

test('fake clock: an active turn that stops updating is hidden after 30s even if active stays true', () => {
  const T0 = 1_800_000_000_000;
  const activity = { active: true, updatedAt: T0, lingerUntil: T0 + 10 * 60_000 };
  assert.equal(activityVisible(activity, T0 + ACTIVITY_IDLE_MS - 1, 0), true);
  assert.equal(activityVisible(activity, T0 + ACTIVITY_IDLE_MS, 0), false);
});

test('fake clock: a finished turn lingers up to 20s after its last update, then hides', () => {
  const ended = 1_800_000_000_000;
  const activity = { active: false, updatedAt: ended, lingerUntil: ended + ACTIVITY_LINGER_MS };
  assert.equal(activityVisible(activity, ended, 0), true);
  assert.equal(activityVisible(activity, ended + ACTIVITY_LINGER_MS - 1, 0), true);
  assert.equal(activityVisible(activity, ended + ACTIVITY_LINGER_MS, 0), false);
});

test('a finished turn without a live linger window is hidden immediately', () => {
  const T0 = 1_800_000_000_000;
  assert.equal(activityVisible({ active: false, updatedAt: T0 }, T0, 0), false);
  assert.equal(activityVisible({ active: false, updatedAt: T0, lingerUntil: T0 - 1 }, T0, 0), false);
  assert.equal(activityVisible({ active: false, updatedAt: T0, lingerUntil: T0 }, T0, 0), false);
});

test('a corrupt far-future lingerUntil cannot keep the overlay alive past 20s', () => {
  const T0 = 1_800_000_000_000;
  const activity = { active: false, updatedAt: T0, lingerUntil: T0 + 10 * 60_000 };
  assert.equal(activityVisible(activity, T0 + ACTIVITY_LINGER_MS - 1, 0), true);
  assert.equal(activityVisible(activity, T0 + ACTIVITY_LINGER_MS, 0), false);
});

test('activity without updatedAt falls back to the file mtime, updatedAt wins when present', () => {
  const T0 = 1_800_000_000_000;
  const oldWriter = { active: true };
  assert.equal(activityVisible(oldWriter, T0 + ACTIVITY_IDLE_MS - 1, T0), true);
  assert.equal(activityVisible(oldWriter, T0 + ACTIVITY_IDLE_MS, T0), false);
  assert.equal(activityVisible(oldWriter, T0 + 60_000, T0 + 50_000), true);
  assert.equal(activityVisible({ active: true, updatedAt: T0 }, T0 + ACTIVITY_IDLE_MS, T0 + ACTIVITY_IDLE_MS - 1_000), false);
});

test('no activity file means the overlay is disabled', () => {
  assert.equal(activityVisible(undefined, 1_800_000_000_000, 1_800_000_000_000), false);
});

test('overlay tick disables the helper when activityVisible is false', () => {
  assert.ok(OVERLAY.includes('const visible = activityVisible(activity, Date.now(), modifiedAt);'));
  assert.ok(OVERLAY.includes("if (!activity || activity.overlayEnabled === false || !visible) { setVisible(false); void helper?.command('progress', { enabled: false, progress: {} }); return; }"));
  assert.ok(OVERLAY.includes('enabled: visible,'));
});
