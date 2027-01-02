import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BRIDGE_WS_PATH,
  BridgeBroker,
  BridgeBrokerError,
  type BridgeSensitiveEvent,
} from '../src/browser/bridgeBroker.ts';
import { createBrowserRouter, formatBridgeTabId, type RoutedBrowser } from '../src/browser/router.ts';
import type { Page } from '../src/browser/page.ts';
import { HandoffController } from '../src/procedures/handoff.ts';
import { TaintTracker } from '../src/procedures/taint.ts';

function connectMockExtension(port: number, token: string, handler: (cmd: Record<string, unknown>) => { ok: true; value: unknown } | { ok: false; error: Record<string, unknown> }): Promise<{
  commands: Record<string, unknown>[];
  close(): Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`);
    const commands: Record<string, unknown>[] = [];
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'hello', token, client: { name: 'mock-ext', version: '0.1.0' } }));
    }, { once: true });
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (msg['type'] === 'welcome') {
        resolve({
          commands,
          close: () => new Promise(res => {
            if (ws.readyState === WebSocket.CLOSED) { res(); return; }
            ws.addEventListener('close', () => res(), { once: true });
            ws.close();
          }),
        });
        return;
      }
      if (msg['type'] === 'command') {
        commands.push(msg);
        const reply = handler(msg);
        ws.send(JSON.stringify({ type: 'result', id: msg['id'], ...reply }));
      }
    });
    ws.addEventListener('error', () => reject(new Error('mock extension ws error')), { once: true });
  });
}

function createFakeBundledBrowser(): { bundled: RoutedBrowser; calls: string[] } {
  const calls: string[] = [];
  const fakePage: Page = {
    open: async url => { calls.push(`bundled.open:${url}`); },
    read: async () => { calls.push('bundled.read'); return 'bundled-page'; },
    delta: async () => { calls.push('bundled.delta'); return 'bundled-delta'; },
    brief: async () => { calls.push('bundled.brief'); return 'bundled-brief'; },
    location: async () => { calls.push('bundled.location'); return 'Bundled · https://isolated.example/'; },
    click: async () => { calls.push('bundled.click'); },
    type: async () => { calls.push('bundled.type'); },
    press: async () => { calls.push('bundled.press'); },
    scroll: async dir => { calls.push(`bundled.scroll:${dir}`); },
    wait: async () => { calls.push('bundled.wait'); },
    has: async () => { calls.push('bundled.has'); return true; },
    extract: async () => { calls.push('bundled.extract'); return []; },
    evaluate: async () => { calls.push('bundled.eval'); return 'ok'; },
    shot: async () => { calls.push('bundled.shot'); return Buffer.from('png'); },
    bringToFront: async () => { calls.push('bundled.bringToFront'); },
    takeDialogs: () => [],
  };
  const bundled: RoutedBrowser = {
    run: async work => work(fakePage, new AbortController().signal),
    scratch: async work => { calls.push('bundled.scratch'); return work(fakePage, new AbortController().signal); },
    show: async () => { calls.push('bundled.show'); },
    tabs: async () => { calls.push('bundled.tabs'); return [{ id: 'iso-1', title: 'Isolated', url: 'https://isolated.example/', current: true }]; },
    switchTab: async id => { calls.push(`bundled.switchTab:${id}`); },
    closePage: async id => { calls.push(`bundled.closePage:${id ?? ''}`); return { closed: true, id: id ?? 'iso-1' }; },
    status: () => ({ state: 'running', binary: 'headless_shell', source: 'bundled', version: '159.0.8154.112' }),
    stop: () => { calls.push('bundled.stop'); },
    dispose: () => { calls.push('bundled.dispose'); },
  };
  return { bundled, calls };
}

test('readonly tab allows read ops and viewport scroll, denies mutating ops with zero commands sent', async () => {
  const reads: string[] = [];
  const broker = new BridgeBroker({ onRead: info => reads.push(info.action) });
  const { port, pairingToken } = await broker.start();
  const ext = await connectMockExtension(port, pairingToken, cmd => {
    switch (cmd['action']) {
      case 'read': return { ok: true, value: 'Orders · https://erp.example/orders' };
      case 'delta': return { ok: true, value: '（无控件变化）' };
      case 'brief': return { ok: true, value: 'brief' };
      case 'location': return { ok: true, value: 'Orders · https://erp.example/orders' };
      case 'has': return { ok: true, value: true };
      case 'extract': return { ok: true, value: [{ id: '1' }] };
      case 'shot': return { ok: true, value: Buffer.from('img').toString('base64') };
      case 'scroll': return { ok: true, value: null };
      case 'wait': return { ok: true, value: null };
      default: return { ok: false, error: { message: `unexpected ${String(cmd['action'])}` } };
    }
  });
  try {
    broker.authorizeTab({ id: 'ro-1', title: 'ERP', url: 'https://erp.example/orders', access: 'readonly' });
    const page = broker.createPage('ro-1');

    assert.equal(await page.read(), 'Orders · https://erp.example/orders');
    assert.equal(await page.delta?.(), '（无控件变化）');
    assert.equal(await page.brief(), 'brief');
    assert.equal(await page.location(), 'Orders · https://erp.example/orders');
    assert.equal(await page.has({ text: 'ok' }), true);
    assert.deepEqual(await page.extract({ list: { css: 'tr' }, fields: {} }), [{ id: '1' }]);
    assert.equal((await page.shot()).toString('utf8'), 'img');
    await page.wait({ text: 'ok' }, 1000);
    // Viewport scroll (no target) is allowed in readonly mode
    await page.scroll('down');

    const sentActions = ext.commands.map(c => c['action']);
    assert.deepEqual(sentActions, ['read', 'delta', 'brief', 'location', 'has', 'extract', 'shot', 'wait', 'scroll']);
    assert.deepEqual(reads, ['read', 'delta', 'brief', 'location', 'has', 'extract', 'shot']);

    // Mutating operations and targeted scroll must be rejected in 0ms without sending any WS command
    const beforeDenied = ext.commands.length;
    const deniedCalls: Array<() => Promise<unknown>> = [
      () => page.click({ ref: 1 }),
      () => page.type({ ref: 2 }, 'hello'),
      () => page.press('Enter'),
      () => page.evaluate('return 1', {}),
      () => page.open('https://other.example/'),
      () => page.bringToFront(),
      () => page.scroll('down', { ref: 3 }),
    ];
    for (const call of deniedCalls) {
      await assert.rejects(call, (err: unknown) => {
        assert.ok(err instanceof BridgeBrokerError);
        assert.equal(err.code, 'BRIDGE_READ_ONLY');
        return true;
      });
    }
    assert.equal(ext.commands.length, beforeDenied);
  } finally {
    await ext.close();
    await broker.stop();
  }
});

test('readwrite tab allows click/type/press/targeted scroll, gates eval by allowEval, denies forbidden URLs', async () => {
  const broker = new BridgeBroker({ allowEval: false });
  const { port, pairingToken } = await broker.start();
  const ext = await connectMockExtension(port, pairingToken, cmd => {
    if (cmd['action'] === 'evaluate') return { ok: true, value: 42 };
    return { ok: true, value: null };
  });
  try {
    // Forbidden URLs cannot be authorized
    for (const url of ['chrome://settings', 'edge://flags', 'file:///C:/secret.txt', 'chrome-extension://abc/popup.html']) {
      assert.throws(
        () => broker.authorizeTab({ id: 'bad', url, access: 'readwrite' }),
        (err: unknown) => {
          assert.ok(err instanceof BridgeBrokerError);
          assert.equal(err.code, 'BRIDGE_FORBIDDEN_URL');
          return true;
        },
      );
    }

    broker.authorizeTab({ id: 'rw-1', title: 'Form', url: 'https://app.example/form', access: 'readwrite' });
    const page = broker.createPage('rw-1');

    await page.click({ ref: 1 });
    await page.type({ ref: 2 }, 'value');
    await page.press('Tab');
    await page.scroll('down', { ref: 3 });
    assert.deepEqual(ext.commands.map(c => c['action']), ['click', 'type', 'press', 'scroll']);

    // evaluate disabled by default
    await assert.rejects(
      () => page.evaluate('return 42', {}),
      (err: unknown) => {
        assert.ok(err instanceof BridgeBrokerError);
        assert.equal(err.code, 'BRIDGE_EVAL_DISABLED');
        return true;
      },
    );
    assert.equal(ext.commands.length, 4);

    // opt-in unlock enables evaluate
    broker.setAllowEval(true);
    assert.equal(await page.evaluate('return 42', {}), 42);
    assert.equal(ext.commands.length, 5);

    // open and bringToFront remain blocked even on readwrite
    for (const call of [() => page.open('https://evil.example/'), () => page.bringToFront()]) {
      await assert.rejects(call, (err: unknown) => {
        assert.ok(err instanceof BridgeBrokerError);
        assert.equal(err.code, 'BRIDGE_READ_ONLY');
        return true;
      });
    }
  } finally {
    await ext.close();
    await broker.stop();
  }
});

test('router is zero-intrusion by default, keeps page_open isolated, taints reads, and wires handoff on sensitive blocks', async () => {
  const sensitiveEvents: BridgeSensitiveEvent[] = [];
  const broker = new BridgeBroker();
  const { port, pairingToken } = await broker.start();
  const ext = await connectMockExtension(port, pairingToken, cmd => {
    if (cmd['action'] === 'read') return { ok: true, value: 'Dashboard · https://sso.example/' };
    if (cmd['action'] === 'type') {
      return {
        ok: false,
        error: {
          code: 'BRIDGE_SENSITIVE_BLOCKED',
          kind: 'password',
          prompt: '检测到密码输入框，请先手动输入密码',
        },
      };
    }
    return { ok: true, value: null };
  });

  const { bundled, calls } = createFakeBundledBrowser();
  // Even if https://sso.example is in trustedOrigins, `bridge:https://sso.example` MUST still taint!
  const taint = new TaintTracker({ trustedOrigins: ['https://sso.example'] });
  const handoff = new HandoffController({ pollMs: 10 });
  const router = createBrowserRouter({
    bundled,
    broker,
    taint,
    handoff,
    handoffTimeoutMs: 2_000,
    onSensitiveBlocked: event => sensitiveEvents.push(event),
  });

  try {
    // 1. Default zero intrusion (no bridge tab authorized)
    const defaultTabs = await router.tabs();
    assert.equal(defaultTabs.length, 1);
    assert.equal(defaultTabs[0]!.id, 'iso-1');
    assert.equal(await router.run(page => page.read()), 'bundled-page');
    assert.equal(taint.dirty(), false);

    // 2. Authorize bridge tab -> merged in tabs(), invisible until switched
    broker.authorizeTab({ id: 'edge-7', title: 'SSO', url: 'https://sso.example/home', access: 'readwrite' });
    const merged = await router.tabs();
    assert.equal(merged.length, 2);
    assert.equal(merged[1]!.id, formatBridgeTabId('edge-7'));
    assert.equal(merged[1]!.bridge, true);
    assert.equal(merged[1]!.access, 'readwrite');
    assert.equal(merged[1]!.current, false);

    // 3. Switch to bridge tab -> reads taint session with `bridge:<origin>`
    await router.switchTab('bridge:edge-7');
    assert.equal(router.activeBridgeTab(), 'bridge:edge-7');
    assert.equal(await router.run(page => page.read()), 'Dashboard · https://sso.example/');
    assert.equal(taint.dirty(), true);
    assert.equal(taint.list()[0]!.source, 'bridge:https://sso.example');

    // 4. Sensitive control interception triggers handoff and blocks execution
    const typePromise = router.run(page => page.type({ ref: 9 }, 'hunter2'));
    await new Promise<void>(resolve => {
      const check = () => handoff.active() ? resolve() : setTimeout(check, 5);
      check();
    });
    assert.equal(sensitiveEvents.length, 1);
    assert.equal(sensitiveEvents[0]!.kind, 'password');
    handoff.continue();

    await assert.rejects(
      () => typePromise,
      (err: unknown) => {
        assert.ok(err instanceof BridgeBrokerError);
        assert.equal(err.code, 'BRIDGE_SENSITIVE_BLOCKED');
        assert.equal(err.detail, '检测到密码输入框，请先手动输入密码（用户已人工接管完成，请先重新读取页面确认状态）');
        return true;
      },
    );

    // 5. closePage and show refuse on active bridge tab
    await assert.rejects(
      () => router.closePage(),
      (err: unknown) => err instanceof BridgeBrokerError && err.code === 'BRIDGE_READ_ONLY',
    );
    await assert.rejects(
      () => router.show(),
      (err: unknown) => err instanceof BridgeBrokerError && err.code === 'BRIDGE_READ_ONLY',
    );

    // 6. router.open always targets bundled isolated browser and switches back
    await router.open('https://isolated.example/new');
    assert.equal(router.activeBridgeTab(), null);
    assert.equal(calls.includes('bundled.open:https://isolated.example/new'), true);
    await router.scratch(page => page.read());
    assert.equal(calls.includes('bundled.scratch'), true);

    // 7. Revoking active bridge tab fails immediately and clears activeBridgeTab
    await router.switchTab('bridge:edge-7');
    broker.revokeTab('edge-7');
    await assert.rejects(
      () => router.run(page => page.read()),
      (err: unknown) => err instanceof BridgeBrokerError && err.code === 'BRIDGE_TAB_NOT_AUTHORIZED',
    );
    assert.equal(router.activeBridgeTab(), null);
  } finally {
    await ext.close();
    await broker.stop();
  }
});
