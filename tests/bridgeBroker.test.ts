import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect as tcpConnect } from 'node:net';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRIDGE_PORT_FILE,
  BRIDGE_WS_PATH,
  BridgeBroker,
  BridgeBrokerError,
  type BridgePortFile,
} from '../src/browser/bridgeBroker.ts';

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-bridge-broker-'));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function connectWs(url: string, options?: { origin?: string }): Promise<{
  ws: WebSocket;
  messages: Record<string, unknown>[];
  waitFor(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  send(payload: Record<string, unknown>): void;
  close(): Promise<number>;
}> {
  return new Promise((resolve, reject) => {
    const ws = options?.origin
      ? new WebSocket(url, { headers: { Origin: options.origin } } as unknown as string[])
      : new WebSocket(url);
    const messages: Record<string, unknown>[] = [];
    const waiters: Array<{ predicate: (msg: Record<string, unknown>) => boolean; resolve: (msg: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }> = [];

    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (w.predicate(msg)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });

    const timer = setTimeout(() => reject(new Error('ws open timeout')), 3000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        ws,
        messages,
        waitFor(predicate, timeoutMs = 3000) {
          const existing = messages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error('waitFor timeout')), timeoutMs);
            waiters.push({ predicate, resolve: res, timer: t });
          });
        },
        send(payload) { ws.send(JSON.stringify(payload)); },
        close() {
          if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(1000);
          return new Promise(res => {
            ws.addEventListener('close', ev => res(ev.code), { once: true });
            ws.close();
          });
        },
      });
    }, { once: true });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('ws error'));
    }, { once: true });
  });
}

function rawUpgrade(port: number, headers: Record<string, string>, path = BRIDGE_WS_PATH): Promise<{ statusLine: string; socket: ReturnType<typeof tcpConnect> }> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(port, '127.0.0.1');
    const key = randomBytes(16).toString('base64');
    const allHeaders: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
      ...headers,
    };
    let data = '';
    const onData = (chunk: Buffer) => {
      data += chunk.toString('utf8');
      const end = data.indexOf('\r\n\r\n');
      if (end >= 0) {
        socket.off('data', onData);
        const statusLine = data.slice(0, data.indexOf('\r\n'));
        resolve({ statusLine, socket });
      }
    };
    socket.on('data', onData);
    socket.on('error', reject);
    socket.once('connect', () => {
      const req = `GET ${path} HTTP/1.1\r\n` + Object.entries(allHeaders).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n';
      socket.write(req);
    });
  });
}

test('broker binds strictly to 127.0.0.1, writes bridge-port.json and removes it on stop', async () => {
  await withTempDir(async dir => {
    const broker = new BridgeBroker({ dataDir: dir });
    const started = await broker.start();
    assert.equal(started.host, '127.0.0.1');
    assert.ok(started.port > 0);
    assert.equal(started.path, BRIDGE_WS_PATH);

    const filePath = join(dir, BRIDGE_PORT_FILE);
    assert.equal(existsSync(filePath), true);
    const meta = JSON.parse(readFileSync(filePath, 'utf8')) as BridgePortFile;
    assert.equal(meta.host, '127.0.0.1');
    assert.equal(meta.port, started.port);
    assert.equal(meta.pairingToken, started.pairingToken);
    assert.equal(meta.path, BRIDGE_WS_PATH);

    await broker.stop();
    assert.equal(existsSync(filePath), false);
    assert.equal(broker.running, false);
  });
});

test('broker rejects web origins, wrong path, unmasked frames, and wrong pairing tokens', async () => {
  const broker = new BridgeBroker({ authTimeoutMs: 500 });
  const { port, pairingToken } = await broker.start();
  try {
    // Disallowed web Origin
    const webOrigin = await rawUpgrade(port, { Origin: 'https://evil.example' });
    assert.equal(webOrigin.statusLine, 'HTTP/1.1 403 Forbidden Origin');
    webOrigin.socket.destroy();

    // Wrong path
    const wrongPath = await rawUpgrade(port, {}, '/other');
    assert.equal(wrongPath.statusLine, 'HTTP/1.1 404 Not Found');
    wrongPath.socket.destroy();

    // Unmasked client frame must be rejected per RFC 6455
    const unmasked = await rawUpgrade(port, { Origin: 'chrome-extension://abcdefghijklmnop' });
    assert.equal(unmasked.statusLine, 'HTTP/1.1 101 Switching Protocols');
    const closePromise = new Promise<void>(resolve => unmasked.socket.once('close', () => resolve()));
    const payload = Buffer.from(JSON.stringify({ type: 'hello', token: pairingToken }), 'utf8');
    unmasked.socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    await closePromise;

    // Wrong pairing token
    const bad = await connectWs(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`);
    const closed = new Promise<number>(res => bad.ws.addEventListener('close', ev => res(ev.code), { once: true }));
    bad.send({ type: 'hello', token: 'wrong-token' });
    const authErr = await bad.waitFor(m => m['type'] === 'authError');
    assert.equal(authErr['code'], 'BRIDGE_AUTH_FAILED');
    assert.equal(await closed, 4003);
    assert.equal(broker.connected, false);

    // Non-hello before auth must also fail
    const skipAuth = await connectWs(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`);
    const closed2 = new Promise<number>(res => skipAuth.ws.addEventListener('close', ev => res(ev.code), { once: true }));
    skipAuth.send({ type: 'tabAuth', tabId: '1', url: 'https://example.com', access: 'readonly' });
    const authErr2 = await skipAuth.waitFor(m => m['type'] === 'authError');
    assert.equal(authErr2['code'], 'BRIDGE_AUTH_FAILED');
    assert.equal(await closed2, 4003);
  } finally {
    await broker.stop();
  }
});

test('broker rotates pairing token, updates port file, and drops existing sessions', async () => {
  await withTempDir(async dir => {
    const broker = new BridgeBroker({ dataDir: dir });
    const { port, pairingToken } = await broker.start();
    try {
      const client = await connectWs(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`);
      const closed = new Promise<number>(res => client.ws.addEventListener('close', ev => res(ev.code), { once: true }));
      client.send({ type: 'hello', token: pairingToken, client: { name: 'bridge-ext', version: '0.1.0' } });
      const welcome = await client.waitFor(m => m['type'] === 'welcome');
      assert.equal(welcome['type'], 'welcome');
      assert.equal(broker.connected, true);

      const nextToken = broker.rotatePairingToken();
      assert.notEqual(nextToken, pairingToken);
      assert.equal(await closed, 4001);
      assert.equal(broker.connected, false);

      const meta = JSON.parse(readFileSync(join(dir, BRIDGE_PORT_FILE), 'utf8')) as BridgePortFile;
      assert.equal(meta.pairingToken, nextToken);

      // Re-connecting with old token fails; new token succeeds
      const oldClient = await connectWs(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`);
      oldClient.send({ type: 'hello', token: pairingToken });
      const err = await oldClient.waitFor(m => m['type'] === 'authError');
      assert.equal(err['code'], 'BRIDGE_AUTH_FAILED');
      await oldClient.close();

      const newClient = await connectWs(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`);
      newClient.send({ type: 'hello', token: nextToken });
      const welcome2 = await newClient.waitFor(m => m['type'] === 'welcome');
      assert.equal(welcome2['type'], 'welcome');
      await newClient.close();
    } finally {
      await broker.stop();
    }
  });
});

test('broker rejects incognito tabs, enforces TTL expiry, and locks tab on debuggerDetached', async () => {
  let nowMs = 1_000_000;
  const lockedEvents: Array<{ tabId: string; reason: string }> = [];
  const broker = new BridgeBroker({
    defaultTtlMs: 60_000,
    now: () => nowMs,
    onTabLocked: info => lockedEvents.push(info),
  });
  const { port, pairingToken } = await broker.start();
  const client = await connectWs(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`);
  try {
    client.send({ type: 'hello', token: pairingToken });
    await client.waitFor(m => m['type'] === 'welcome');

    // Incognito tab is strictly refused
    client.send({
      type: 'tabAuth',
      tabId: 'incog-1',
      url: 'https://secret.example/',
      title: 'Private',
      access: 'readonly',
      incognito: true,
      source: 'popup',
    });
    const incogAck = await client.waitFor(m => m['type'] === 'authAck' && m['tabId'] === 'incog-1');
    assert.equal(incogAck['access'], 'none');
    assert.equal(incogAck['code'], 'BRIDGE_TAB_NOT_AUTHORIZED');
    assert.equal(broker.listAuthorizedTabs().length, 0);

    // Authorize normal tab
    client.send({
      type: 'tabAuth',
      tabId: 'tab-42',
      url: 'https://intranet.example/orders',
      title: 'Orders',
      access: 'readonly',
      source: 'popup',
    });
    const ack = await client.waitFor(m => m['type'] === 'authAck' && m['tabId'] === 'tab-42');
    assert.equal(ack['access'], 'readonly');
    assert.equal(broker.listAuthorizedTabs().length, 1);

    // Expire TTL
    nowMs += 60_000;
    assert.equal(broker.listAuthorizedTabs().length, 0);
    await assert.rejects(
      () => broker.createPage('tab-42').read(),
      (err: unknown) => {
        assert.ok(err instanceof BridgeBrokerError);
        assert.equal(err.code, 'BRIDGE_TAB_NOT_AUTHORIZED');
        return true;
      },
    );

    // Re-authorize, then user cancels debugger banner -> persistent lock
    client.send({
      type: 'tabAuth',
      tabId: 'tab-42',
      url: 'https://intranet.example/orders',
      title: 'Orders',
      access: 'readonly',
      source: 'popup',
    });
    await client.waitFor(m => m['type'] === 'authAck' && m['tabId'] === 'tab-42' && m['access'] === 'readonly');

    client.send({ type: 'debuggerDetached', tabId: 'tab-42', reason: 'canceled_by_user' });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(lockedEvents.length, 1);
    assert.equal(lockedEvents[0]!.tabId, 'tab-42');
    assert.equal(broker.listAuthorizedTabs().length, 0);

    // Silent restore cannot unlock
    client.send({
      type: 'tabAuth',
      tabId: 'tab-42',
      url: 'https://intranet.example/orders',
      access: 'readonly',
      source: 'restore',
    });
    const restoreAck = await client.waitFor(m => m['type'] === 'authAck' && m['code'] === 'BRIDGE_TAB_LOCKED');
    assert.equal(restoreAck['locked'], true);

    await assert.rejects(
      () => broker.createPage('tab-42').read(),
      (err: unknown) => {
        assert.ok(err instanceof BridgeBrokerError);
        assert.equal(err.code, 'BRIDGE_TAB_LOCKED');
        return true;
      },
    );

    // Explicit popup re-authorization unlocks
    client.send({
      type: 'tabAuth',
      tabId: 'tab-42',
      url: 'https://intranet.example/orders',
      access: 'readonly',
      source: 'popup',
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(broker.listAuthorizedTabs().length, 1);
  } finally {
    await client.close();
    await broker.stop();
  }
});

test('broker halt revokes all tabs and cancels in-flight commands immediately', async () => {
  const haltedReasons: string[] = [];
  const broker = new BridgeBroker({ onHalt: r => haltedReasons.push(r) });
  const { port, pairingToken } = await broker.start();
  const client = await connectWs(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`);
  try {
    client.send({ type: 'hello', token: pairingToken });
    await client.waitFor(m => m['type'] === 'welcome');

    broker.authorizeTab({ id: 't1', url: 'https://a.example', title: 'A', access: 'readonly' });
    assert.equal(broker.listAuthorizedTabs().length, 1);

    const commandSeen = client.waitFor(m => m['type'] === 'command' && m['tabId'] === 't1');
    const pendingRead = broker.createPage('t1').read();
    await commandSeen;

    client.send({ type: 'halt', reason: '扩展隐私幕布急停' });
    await assert.rejects(
      () => pendingRead,
      (err: unknown) => {
        assert.ok(err instanceof BridgeBrokerError);
        assert.equal(err.code, 'BRIDGE_HALTED');
        assert.equal(err.detail, '扩展隐私幕布急停');
        return true;
      },
    );
    assert.equal(broker.isHalted, true);
    assert.equal(broker.listAuthorizedTabs().length, 0);
    assert.deepEqual(haltedReasons, ['扩展隐私幕布急停']);

    broker.clearHalt();
    assert.equal(broker.isHalted, false);
    const clearedMsg = await client.waitFor(m => m['type'] === 'haltCleared');
    assert.equal(clearedMsg['type'], 'haltCleared');
  } finally {
    await client.close();
    await broker.stop();
  }
});
