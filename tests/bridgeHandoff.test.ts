import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_STATE_FILE,
  BRIDGE_WS_PATH,
  BridgeBroker,
  BridgeBrokerError,
  readBridgePortFile,
  type BridgeStateFile,
} from '../src/browser/bridgeBroker.ts';
import { createBrowserRouter, type RoutedBrowser } from '../src/browser/router.ts';
import type { Page } from '../src/browser/page.ts';
import { HANDOFF_CONTROL_FILE, HANDOFF_FILE, HandoffController } from '../src/procedures/handoff.ts';
import { TaintTracker } from '../src/procedures/taint.ts';
// @ts-expect-error -- bridge-ext/guard.js is ESM JavaScript without type declarations
import { DEFAULT_TTL_MS, detectSensitiveControl, formatRemaining, isCommandAllowedInMode, isForbiddenUrl, isLoopbackPort } from '../bridge-ext/guard.js';
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';
// @ts-expect-error -- plugin/lib/settings.js is ESM JavaScript without type declarations
import { generateBridgePairingToken, normalizeBrowserBridgePref } from '../plugin/lib/settings.js';

const REPO_ROOT = join(fileURLToPath(import.meta.url), '..', '..');

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-bridge-handoff-'));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function invokeRoute(
  api: ReturnType<typeof createSettingsApi>,
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const entry = api.routes.find((r: { path: string }) => r.path === path);
  assert.ok(entry, `missing route ${path}`);
  const method = options.method ?? 'GET';
  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : '';
  const listeners = new Map<string, Array<(arg?: unknown) => void>>();
  const req = {
    method,
    url: path,
    headers: {
      host: '127.0.0.1:3000',
      ...(rawBody ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    on(event: string, fn: (arg?: unknown) => void) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return req;
    },
    destroy() {},
  };
  let resolved = false;
  let statusCode = 200;
  let chunks = '';
  return new Promise(resolve => {
    const res = {
      statusCode: 200,
      headersSent: false,
      setHeader() {},
      end(chunk?: string) {
        if (resolved) return;
        resolved = true;
        res.headersSent = true;
        if (chunk) chunks += chunk;
        statusCode = res.statusCode;
        resolve({ status: statusCode, json: chunks ? JSON.parse(chunks) as Record<string, unknown> : {} });
      },
    };
    entry.handler(req as never, res as never);
    queueMicrotask(() => {
      if (rawBody) {
        for (const fn of listeners.get('data') ?? []) fn(Buffer.from(rawBody, 'utf8'));
      }
      for (const fn of listeners.get('end') ?? []) fn();
    });
  });
}

test('bridge-ext manifest enforces MV3, incognito not_allowed, and all referenced files exist', () => {
  const extDir = join(REPO_ROOT, 'bridge-ext');
  const manifest = JSON.parse(readFileSync(join(extDir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest['manifest_version'], 3);
  assert.equal(manifest['incognito'], 'not_allowed');
  assert.equal((manifest['background'] as Record<string, unknown>)['service_worker'], 'background.js');
  assert.equal((manifest['action'] as Record<string, unknown>)['default_popup'], 'popup.html');

  for (const file of ['manifest.json', 'guard.js', 'background.js', 'popup.html', 'popup.js', 'README.md']) {
    assert.equal(existsSync(join(extDir, file)), true, `missing bridge-ext/${file}`);
  }
});

test('bridge-ext guard.js blocks forbidden URLs, gates readonly/readwrite, and detects sensitive controls', () => {
  assert.equal(DEFAULT_TTL_MS, 30 * 60 * 1000);
  assert.equal(isLoopbackPort(1), true);
  assert.equal(isLoopbackPort(65535), true);
  assert.equal(isLoopbackPort(0), false);
  assert.equal(isLoopbackPort(70000), false);

  assert.equal(isForbiddenUrl('https://erp.example/orders'), false);
  assert.equal(isForbiddenUrl('http://127.0.0.1:8080/'), false);
  assert.equal(isForbiddenUrl('chrome://settings'), true);
  assert.equal(isForbiddenUrl('edge://extensions'), true);
  assert.equal(isForbiddenUrl('file:///C:/a.txt'), true);
  assert.equal(isForbiddenUrl(''), true);

  assert.equal(isCommandAllowedInMode('none', 'read', {}).ok, false);
  assert.equal(isCommandAllowedInMode('readonly', 'read', {}).ok, true);
  assert.equal(isCommandAllowedInMode('readonly', 'scroll', { direction: 'down' }).ok, true);
  assert.equal(isCommandAllowedInMode('readonly', 'scroll', { direction: 'down', target: { ref: 1 } }).code, 'BRIDGE_READ_ONLY');
  assert.equal(isCommandAllowedInMode('readonly', 'click', {}).code, 'BRIDGE_READ_ONLY');
  assert.equal(isCommandAllowedInMode('readonly', 'evaluate', {}).code, 'BRIDGE_READ_ONLY');
  assert.equal(isCommandAllowedInMode('readwrite', 'click', {}).ok, true);
  assert.equal(isCommandAllowedInMode('readwrite', 'open', {}).code, 'BRIDGE_READ_ONLY');

  // Sensitive control detection
  assert.equal(detectSensitiveControl({ tag: 'input', type: 'password' })?.kind, 'password');
  assert.equal(detectSensitiveControl({ tag: 'input', type: 'text', autocomplete: 'one-time-code' })?.kind, 'otp');
  assert.equal(detectSensitiveControl({ tag: 'input', type: 'text', placeholder: '请输入短信验证码' })?.kind, 'otp');
  assert.equal(detectSensitiveControl({ tag: 'button', text: '确认支付' })?.kind, 'payment');
  assert.equal(detectSensitiveControl({ tag: 'input', type: 'text', autocomplete: 'cc-number' })?.kind, 'payment');
  assert.equal(detectSensitiveControl({ tag: 'input', type: 'text', placeholder: '搜索订单号' }), null);

  assert.equal(formatRemaining(1000, 1000), '已过期');
  assert.equal(formatRemaining(125_000, 0), '2:05');
});

test('bridge sensitive interception writes handoff.json, lifts extension privacy curtain on resolve, and cleans up', async () => {
  await withTempDir(async dir => {
    const privacyStates: boolean[] = [];
    const clearedTabs: string[] = [];
    const broker = new BridgeBroker({ dataDir: dir });
    const { port, pairingToken } = await broker.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'hello', token: pairingToken }));
      }, { once: true });
      ws.addEventListener('message', ev => {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (msg['type'] === 'welcome') resolve();
        if (msg['type'] === 'clearPrivacy' && typeof msg['tabId'] === 'string') {
          clearedTabs.push(msg['tabId']);
        }
        if (msg['type'] === 'command' && msg['action'] === 'type') {
          ws.send(JSON.stringify({
            type: 'result',
            id: msg['id'],
            ok: false,
            error: { code: 'BRIDGE_SENSITIVE_BLOCKED', kind: 'otp', prompt: '检测到验证码输入框，请手动输入' },
          }));
        }
      });
      ws.addEventListener('error', () => reject(new Error('ws failed')), { once: true });
    });

    const dummyPage = { takeDialogs: () => [] } as unknown as Page;
    const bundled: RoutedBrowser = {
      run: async work => work(dummyPage, new AbortController().signal),
      scratch: async work => work(dummyPage, new AbortController().signal),
      show: async () => {},
      tabs: async () => [],
      switchTab: async () => {},
      closePage: async () => ({ closed: false, id: null }),
      status: () => ({ state: 'stopped', binary: null, source: 'bundled' }),
      stop: () => {},
      dispose: () => {},
    };
    const handoff = new HandoffController({
      dataDir: dir,
      pollMs: 15,
      onPrivacy: active => privacyStates.push(active),
    });
    const taint = new TaintTracker();
    const router = createBrowserRouter({ bundled, broker, taint, handoff, handoffTimeoutMs: 5_000 });

    try {
      broker.authorizeTab({ id: 'otp-tab', title: 'Login', url: 'https://login.example/', access: 'readwrite' });
      assert.equal(readBridgePortFile(dir)?.port, port);
      const stateSnap = JSON.parse(readFileSync(join(dir, BRIDGE_STATE_FILE), 'utf8')) as BridgeStateFile;
      assert.equal(stateSnap.connected, true);
      assert.equal(stateSnap.tabs.length, 1);
      assert.equal(stateSnap.tabs[0]!.id, 'otp-tab');

      await router.switchTab('bridge:otp-tab');
      const task = router.run(page => page.type({ ref: 1 }, '123456'));

      const handoffFile = join(dir, HANDOFF_FILE);
      for (let i = 0; i < 40 && !existsSync(handoffFile); i++) {
        await new Promise(r => setTimeout(r, 15));
      }
      assert.equal(existsSync(handoffFile), true);
      const state = JSON.parse(readFileSync(handoffFile, 'utf8')) as { id: string; status: string; surface?: string };
      assert.equal(state.status, 'waiting');
      assert.equal(state.surface, 'bridge:https://login.example');

      // Simulate settings page clicking cancel via handoff-control.json
      writeFileSync(join(dir, HANDOFF_CONTROL_FILE), JSON.stringify({ id: state.id, action: 'cancel' }), 'utf8');

      await assert.rejects(
        () => task,
        (err: unknown) => {
          assert.ok(err instanceof BridgeBrokerError);
          assert.equal(err.code, 'BRIDGE_SENSITIVE_BLOCKED');
          assert.equal(err.detail, '检测到验证码输入框，请手动输入（用户已取消人工接管）');
          return true;
        },
      );
      assert.equal(existsSync(handoffFile), false);
      assert.deepEqual(privacyStates, [true, false]);
      for (let i = 0; i < 20 && clearedTabs.length === 0; i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      assert.deepEqual(clearedTabs, ['otp-tab']);
    } finally {
      ws.close();
      await broker.stop();
      assert.equal(existsSync(join(dir, BRIDGE_STATE_FILE)), false);
    }
  });
});

test('settings helpers and routes expose browserBridge config, token rotation, revoke, halt, and CSRF guard', async () => {
  await withTempDir(async dir => {
    assert.deepEqual(normalizeBrowserBridgePref(undefined), { enabled: false, allowEval: false, ttlMinutes: 30, pairingToken: '', halted: false });
    assert.equal(normalizeBrowserBridgePref({ ttlMinutes: 999 }).ttlMinutes, 240);
    assert.equal(normalizeBrowserBridgePref({ ttlMinutes: 0 }).ttlMinutes, 1);
    assert.ok(generateBridgePairingToken().length >= 24);

    const api = createSettingsApi({ dataDir: dir, config: {} });

    // Default status: disabled, empty authorizedTabs
    const initial = await invokeRoute(api, '/plugin-status');
    assert.equal(initial.status, 200);
    const initialStatus = initial.json['value'] as Record<string, unknown>;
    const initialBridge = initialStatus['browserBridge'] as Record<string, unknown>;
    assert.equal(initialBridge['enabled'], false);
    assert.equal(initialBridge['allowEval'], false);
    assert.equal(initialBridge['ttlMinutes'], 30);
    assert.deepEqual(initialBridge['authorizedTabs'], []);

    // CSRF rejection
    const csrf = await invokeRoute(api, '/browser/bridge/config', {
      method: 'POST',
      body: { enabled: true },
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(csrf.status, 403);

    // Enable -> automatically generates pairing token
    const enabled = await invokeRoute(api, '/browser/bridge/config', {
      method: 'POST',
      body: { enabled: true, ttlMinutes: 45 },
    });
    assert.equal(enabled.status, 200);
    const bb1 = enabled.json['browserBridge'] as Record<string, unknown>;
    assert.equal(bb1['enabled'], true);
    assert.equal(bb1['ttlMinutes'], 45);
    assert.ok(typeof bb1['pairingToken'] === 'string' && (bb1['pairingToken'] as string).length >= 24);

    // Rotate pairing token -> pref/control/UI response all share the EXACT new token (never stale bridge-port.json)
    writeFileSync(join(dir, 'bridge-port.json'), JSON.stringify({
      version: 1,
      host: '127.0.0.1',
      port: 54321,
      path: '/bridge',
      pairingToken: 'stale-port-token',
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }), 'utf8');
    const rotated = await invokeRoute(api, '/browser/bridge/token/rotate', { method: 'POST', body: {} });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.json['pairingToken'], bb1['pairingToken']);
    assert.notEqual(rotated.json['pairingToken'], 'stale-port-token');
    assert.equal((rotated.json['browserBridge'] as Record<string, unknown>)['pairingToken'], rotated.json['pairingToken']);
    const controlRotate = JSON.parse(readFileSync(join(dir, 'bridge-control.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(controlRotate['action'], 'rotateToken');
    assert.equal(controlRotate['pairingToken'], rotated.json['pairingToken']);

    // Seed bridge-state.json with one expired tab + two active tabs; expired tab is filtered out of UI status
    writeFileSync(join(dir, BRIDGE_STATE_FILE), JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      port: 54321,
      connected: true,
      halted: false,
      tabs: [
        { id: 'expired', title: 'Old', origin: 'https://old.example', access: 'readonly', locked: false, expiresAt: Date.now() - 1000 },
        { id: 't1', title: 'A', origin: 'https://a.example', access: 'readonly', locked: false, expiresAt: null },
        { id: 't2', title: 'B', origin: 'https://b.example', access: 'readwrite', locked: false, expiresAt: null },
      ],
    }), 'utf8');

    const revoked = await invokeRoute(api, '/browser/bridge/revoke', { method: 'POST', body: { tabId: 't1' } });
    assert.equal(revoked.status, 200);
    const afterRevoke = (revoked.json['browserBridge'] as Record<string, unknown>)['authorizedTabs'] as Array<{ id: string }>;
    assert.deepEqual(afterRevoke.map(t => t.id), ['t2']);

    const halted = await invokeRoute(api, '/browser/bridge/halt', { method: 'POST', body: {} });
    assert.equal(halted.status, 200);
    const afterHalt = halted.json['browserBridge'] as Record<string, unknown>;
    assert.equal(afterHalt['halted'], true);
    assert.deepEqual(afterHalt['authorizedTabs'], []);
    assert.equal(JSON.parse(readFileSync(join(dir, 'browser-bridge.json'), 'utf8')).halted, true);

    const cleared = await invokeRoute(api, '/browser/bridge/clear-halt', { method: 'POST', body: {} });
    assert.equal(cleared.status, 200);
    const afterClear = cleared.json['browserBridge'] as Record<string, unknown>;
    assert.equal(afterClear['halted'], false);
    assert.equal(JSON.parse(readFileSync(join(dir, 'browser-bridge.json'), 'utf8')).halted, false);
    const controlClear = JSON.parse(readFileSync(join(dir, 'bridge-control.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(controlClear['action'], 'clearHalt');
  });
});
