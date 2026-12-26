import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { collectWarnings, documentOpenOutcome, runSelftest } from '../src/selftest.ts';
import type { SelftestItem, SelftestReport } from '../src/selftest.ts';
import type { Browser } from '../src/browser/browser.ts';
import type { Desktop } from '../src/desktop/desktop.ts';

interface FakeState {
  value: string;
  out: string;
  opened: string[];
  calls: string[];
}

interface FakeOptions {
  /** evaluate 返回这个值（默认返回模拟出来的 #out 文本）。 */
  evaluateResult?: unknown;
  /** open 永不返回，用来模拟挂死。 */
  hangOpen?: boolean;
  /** open 抛错。 */
  openError?: string;
  /** status() 返回的浏览器状态。 */
  browserState?: 'missing' | 'stopped' | 'running';
  /** status() 抛出的错误信息。 */
  statusError?: string;
  /** status() 附带的 code/detail/hint。 */
  browserStatusDetail?: { code?: string; detail?: string; hint?: string };
}

function fakeBrowser(options: FakeOptions = {}): { browser: Browser; state: FakeState } {
  const state: FakeState = { value: '', out: '', opened: [], calls: [] };
  const page = {
    async open(url: string): Promise<void> {
      if (options.hangOpen) return new Promise<void>(() => {});
      if (options.openError) throw new Error(options.openError);
      const response = await fetch(url);
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.ok(html.includes('id="q"'), '本地页面应该有 input#q');
      assert.ok(html.includes('id="go"'), '本地页面应该有 button#go');
      state.opened.push(url);
      state.calls.push('open');
    },
    async type(_target: unknown, text: string): Promise<void> {
      state.value = text;
      state.calls.push('type');
    },
    async click(): Promise<void> {
      state.out = state.value.toUpperCase();
      state.calls.push('click');
    },
    async evaluate(): Promise<unknown> {
      return options.evaluateResult !== undefined ? options.evaluateResult : state.out;
    },
    async shot(): Promise<Buffer> {
      return Buffer.from('fake-png-bytes');
    },
    async wait(): Promise<void> {},
    async read(): Promise<string> { return ''; },
    async brief(): Promise<string> { return ''; },
    async press(): Promise<void> {},
    async scroll(): Promise<void> {},
    async has(): Promise<boolean> { return true; },
    async extract(): Promise<never[]> { return []; },
    async bringToFront(): Promise<void> {},
  };

  const browser = {
    async run<T>(work: (p: unknown, signal: AbortSignal) => Promise<T>): Promise<T> {
      return work(page, new AbortController().signal);
    },
    async scratch<T>(work: (p: unknown, signal: AbortSignal) => Promise<T>): Promise<T> {
      return work(page, new AbortController().signal);
    },
    show(): void {},
    status(): { state: 'missing' | 'stopped' | 'running'; binary: string | null } {
      if (options.statusError) throw new Error(options.statusError);
      return { state: options.browserState ?? 'running', binary: null, ...(options.browserStatusDetail ?? {}) };
    },
    stop(): void {},
  } as unknown as Browser;

  return { browser, state };
}

function makeDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'cu-selftest-test-'));
}

function byId(report: SelftestReport, id: string) {
  const item = report.items.find(entry => entry.id === id);
  assert.ok(item, `报告里应该有 ${id} 项`);
  return item;
}

test('报告结构完整，离线项按预期 passed/skipped', async () => {
  const dataDir = makeDataDir();
  try {
    const { browser, state } = fakeBrowser();
    const lines: string[] = [];
    const report = await runSelftest({ dataDir, browser, allowNetwork: false, log: line => lines.push(line) });

    assert.equal(typeof report.startedAt, 'string');
    assert.equal(typeof report.finishedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(report.startedAt)));
    assert.ok(!Number.isNaN(Date.parse(report.finishedAt)));
    assert.equal(typeof report.ok, 'boolean');

    assert.deepEqual(report.items.map(item => item.id), ['environment', 'browser-local', 'desktop-window', 'l3-auth', 'background-isolation', 'web-demo', 'cleanup']);
    for (const item of report.items) {
      assert.equal(typeof item.name, 'string');
      assert.ok(['passed', 'failed', 'skipped'].includes(item.status));
      assert.equal(typeof item.detail, 'string');
      assert.equal(typeof item.ms, 'number');
      assert.ok(item.ms >= 0);
    }

    assert.equal(byId(report, 'environment').status, 'passed');
    assert.equal(byId(report, 'browser-local').status, 'passed');
    assert.equal(byId(report, 'desktop-window').status, 'skipped');
    assert.match(byId(report, 'desktop-window').detail, /desktop/);
    assert.equal(byId(report, 'l3-auth').status, 'passed');
    assert.equal(byId(report, 'l3-auth').subchecks?.length, 8);
    assert.equal(byId(report, 'background-isolation').status, 'skipped');
    assert.match(byId(report, 'background-isolation').detail, /desktop/);
    assert.equal(byId(report, 'web-demo').status, 'skipped');
    assert.match(byId(report, 'web-demo').detail, /allowNetwork/);
    assert.equal(byId(report, 'cleanup').status, 'passed');
    assert.equal(report.ok, true);
    assert.equal(report.warnings, undefined);

    // 真的起了本地 HTTP server：fake page.open 用 fetch 读到了页面。
    assert.equal(state.opened.length, 1);
    assert.match(state.opened[0]!, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.deepEqual(state.calls, ['open', 'type', 'click']);

    const shots = byId(report, 'browser-local').screenshots;
    assert.ok(shots && shots.length === 1);
    assert.ok(isAbsolute(shots[0]!));
    assert.equal(dirname(shots[0]!), join(dataDir, 'selftest'));
    assert.match(basename(shots[0]!), /^\d{8}-\d{6}-browser-local\.png$/);
    assert.ok(existsSync(shots[0]!));
    assert.deepEqual(readFileSync(shots[0]!), Buffer.from('fake-png-bytes'));
    assert.ok(lines.some(line => line.includes('browser-local')));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('browser-local 断言错误时转成 failed，runSelftest 不 reject', async () => {
  const dataDir = makeDataDir();
  try {
    const { browser } = fakeBrowser({ evaluateResult: 'WRONG OUTPUT' });
    const report = await runSelftest({ dataDir, browser, allowNetwork: false });
    const item = byId(report, 'browser-local');
    assert.equal(item.status, 'failed');
    assert.match(item.detail, /WRONG OUTPUT/);
    assert.equal(report.ok, false);
    assert.equal(byId(report, 'cleanup').status, 'passed');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('browser-local 超时不会挂死，超时项记 failed', async () => {
  const dataDir = makeDataDir();
  try {
    const { browser } = fakeBrowser({ hangOpen: true });
    const started = Date.now();
    const report = await runSelftest({ dataDir, browser, allowNetwork: false, timeouts: { browserLocal: 300 } });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 10_000, `应该在超时后很快返回，实际 ${elapsed}ms`);
    const item = byId(report, 'browser-local');
    assert.equal(item.status, 'failed');
    assert.match(item.detail, /超时/);
    assert.equal(report.ok, false);
    // cleanup 仍然能关掉 browser-local 留下的 server
    assert.equal(byId(report, 'cleanup').status, 'passed');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('浏览器缺失时 browser-local 记 failed 并给修复建议（不 skip）', async () => {
  const dataDir = makeDataDir();
  try {
    const { browser, state } = fakeBrowser({
      browserState: 'missing',
      browserStatusDetail: { code: 'BROWSER_RUNTIME_MISSING', detail: '找不到内置浏览器清单', hint: '运行 node scripts/fetch-chromium.mjs --verify 检查内置运行时。' },
    });
    const report = await runSelftest({ dataDir, browser, allowNetwork: false });
    const item = byId(report, 'browser-local');
    assert.equal(item.status, 'failed');
    assert.equal(item.detail, '内置 Chromium 浏览器不可用（BROWSER_RUNTIME_MISSING）：找不到内置浏览器清单。修复建议：运行 node scripts/fetch-chromium.mjs --verify 检查内置运行时。');
    assert.equal(report.ok, false);
    assert.equal(state.opened.length, 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('浏览器状态没有 hint 时有默认修复建议', async () => {
  const dataDir = makeDataDir();
  try {
    const { browser } = fakeBrowser({ browserState: 'missing' });
    const report = await runSelftest({ dataDir, browser, allowNetwork: false });
    const item = byId(report, 'browser-local');
    assert.equal(item.status, 'failed');
    assert.equal(item.detail, '内置 Chromium 浏览器不可用。修复建议：运行 node scripts/fetch-chromium.mjs --verify 检查内置 Chromium 运行时。');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('browser.status() 抛错时 browser-local 记 failed 并给修复建议', async () => {
  const dataDir = makeDataDir();
  try {
    const { browser } = fakeBrowser({ statusError: 'status broke' });
    const report = await runSelftest({ dataDir, browser, allowNetwork: false });
    const item = byId(report, 'browser-local');
    assert.equal(item.status, 'failed');
    assert.equal(item.detail, 'browser.status() 抛错：status broke。修复建议：运行 node scripts/fetch-chromium.mjs --verify 检查内置 Chromium 运行时。');
    assert.equal(report.ok, false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('l3-auth 自测项用注入的 fake 跑通，不弹真实通知', async () => {
  const dataDir = makeDataDir();
  try {
    const { browser } = fakeBrowser();
    const report = await runSelftest({ dataDir, browser, allowNetwork: false, only: ['l3-auth'] });
    const item = byId(report, 'l3-auth');
    assert.equal(item.status, 'passed');
    assert.deepEqual(item.subchecks?.map(sub => sub.id), ['l3-alert', 'l3-timeout', 'l3-allow', 'l3-session', 'l3-restore', 'l3-audit', 'l3-secure', 'l3-snapshot']);
    assert.ok(item.subchecks?.every(sub => sub.status === 'passed'));
    assert.match(item.detail, /^L3 前台授权自测 8 项全部通过/);
    assert.equal(report.ok, true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function fakeDesktopEnvironment(): Record<string, unknown> {
  return { foreground: 1, focus: 2, cursor: [3, 4], clipboard: { present: false, text: null }, ime: null, display: [1920, 1080], audio: { devices: ['OK'], audiodg: true } };
}

test('background-isolation：desktop.environment() 前后一致时通过', async () => {
  const dataDir = makeDataDir();
  try {
    const { browser } = fakeBrowser();
    const env = fakeDesktopEnvironment();
    let acts = 0;
    const desktop = {
      environment: async () => JSON.parse(JSON.stringify(env)),
      act: async (input: { action: string }) => { acts++; assert.equal(input.action, 'displays'); return { text: '显示器' }; },
    } as unknown as Desktop;
    const report = await runSelftest({ dataDir, browser, desktop, allowNetwork: false, only: ['background-isolation'] });
    const item = byId(report, 'background-isolation');
    assert.equal(item.status, 'passed');
    assert.deepEqual(item.subchecks?.map(sub => sub.id), ['bg-env-shape', 'bg-env-stable', 'bg-overlay-static']);
    assert.ok(item.subchecks?.every(sub => sub.status === 'passed'));
    assert.equal(acts, 1);
    assert.equal(report.ok, true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('background-isolation：后台动作改变前台环境时该子项 failed', async () => {
  const dataDir = makeDataDir();
  try {
    const { browser } = fakeBrowser();
    const env = fakeDesktopEnvironment();
    const changed = { ...env, foreground: 99 };
    const seq = [env, env, changed];
    let n = 0;
    const desktop = {
      environment: async () => seq[Math.min(n++, seq.length - 1)],
      act: async () => ({ text: '显示器' }),
    } as unknown as Desktop;
    const report = await runSelftest({ dataDir, browser, desktop, allowNetwork: false, only: ['background-isolation'] });
    const item = byId(report, 'background-isolation');
    assert.equal(item.status, 'failed');
    const sub = item.subchecks?.find(entry => entry.id === 'bg-env-stable');
    assert.equal(sub?.status, 'failed');
    assert.match(sub?.detail ?? '', /foreground/);
    assert.equal(report.ok, false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('documentOpenOutcome：内置查看器 warning 不判失败，原文带出', () => {
  const warning = '系统没有为 C:\\docs\\a.txt 关联默认程序；已用插件内置查看器完成打开/关闭。';
  const withWarning = documentOpenOutcome({
    text: '系统没有为 C:\\docs\\a.txt 关联默认程序（warning），已用插件内置查看器打开（窗口：Evolution CU Viewer - C:\\docs\\a.txt）；看截图确认。',
    warning,
  }, 'C:\\docs\\a.txt');
  assert.equal(withWarning.warning, warning);
  assert.match(withWarning.detail, /已用插件内置查看器打开文档/);
  assert.match(withWarning.detail, /warning/);

  const normal = documentOpenOutcome({ text: '已用默认程序打开 C:\\docs\\a.txt（窗口：记事本）；看截图确认。' }, 'C:\\docs\\a.txt');
  assert.equal(normal.warning, undefined);
  assert.equal(normal.detail, '已用默认程序打开文档 C:\\docs\\a.txt，窗口出现。');

  assert.throws(() => documentOpenOutcome({ text: '没有打开' }, 'x'), /打开文档返回/);
});

test('collectWarnings 汇总去重，warning 不影响 ok', () => {
  const item = (warnings: string[]): SelftestItem => ({ id: 'x', name: 'x', status: 'passed', detail: '', ms: 0, warnings });
  assert.deepEqual(collectWarnings([item(['a']), item(['a', 'b'])]), ['a', 'b']);
  assert.deepEqual(collectWarnings([item([])]), []);
});
