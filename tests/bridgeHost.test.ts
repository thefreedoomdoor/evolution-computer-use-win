import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRIDGE_CONTROL_FILE, BRIDGE_OWNER_LOCK_FILE, BRIDGE_PORT_FILE, readBridgePortFile } from '../src/browser/bridgeBroker.ts';
import { BROWSER_BRIDGE_PREF_FILE, createBridgeHost, readBrowserBridgePref } from '../src/browser/bridgeHost.ts';

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-bridge-host-'));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('bridgeHost stays completely idle when browser-bridge.json is missing or disabled', async () => {
  await withTempDir(async dir => {
    assert.equal(readBrowserBridgePref(dir).enabled, false);
    const host = createBridgeHost({ dataDir: dir, pollMs: 50 });
    await host.sync();
    assert.equal(host.broker(), undefined);
    assert.equal(host.isOwner(), false);
    assert.equal(existsSync(join(dir, BRIDGE_PORT_FILE)), false);
    assert.equal(existsSync(join(dir, BRIDGE_OWNER_LOCK_FILE)), false);
    await host.stop();
  });
});

test('bridgeHost starts broker when enabled, adopts exact rotateToken, revokes tabs, persists halt, and clears halt', async () => {
  await withTempDir(async dir => {
    const prefPath = join(dir, BROWSER_BRIDGE_PREF_FILE);
    writeFileSync(prefPath, JSON.stringify({
      version: 1,
      enabled: true,
      allowEval: false,
      ttlMinutes: 30,
      pairingToken: 'initial-pair-token-1234567890',
      halted: false,
    }), 'utf8');

    const host = createBridgeHost({ dataDir: dir, pollMs: 5000 });
    try {
      await host.sync();
      const broker = host.broker();
      assert.ok(broker, 'broker should be started when enabled=true');
      assert.equal(host.isOwner(), true);
      assert.equal(broker.running, true);
      assert.equal(readBridgePortFile(dir)?.pairingToken, 'initial-pair-token-1234567890');

      // Update allowEval dynamically
      writeFileSync(prefPath, JSON.stringify({
        version: 1,
        enabled: true,
        allowEval: true,
        ttlMinutes: 30,
        pairingToken: 'initial-pair-token-1234567890',
        halted: false,
      }), 'utf8');
      await host.sync();
      assert.equal(broker.getAllowEval(), true);

      // Authorize a tab, then revoke it via bridge-control.json
      broker.authorizeTab({ id: 'tab-9', title: 'Doc', url: 'https://doc.example/', access: 'readonly' });
      assert.equal(broker.listAuthorizedTabs().length, 1);

      const controlPath = join(dir, BRIDGE_CONTROL_FILE);
      writeFileSync(controlPath, JSON.stringify({
        version: 1,
        action: 'revoke',
        tabId: 'tab-9',
        targetPid: process.pid,
        at: '2027-01-02T12:00:00.000Z',
      }), 'utf8');
      await host.sync();
      assert.equal(broker.listAuthorizedTabs().length, 0);
      assert.equal(existsSync(controlPath), false);

      // Authorize again, then rotateToken with explicit token -> broker adopts EXACT token and revokes existing tabs
      broker.authorizeTab({ id: 'tab-10', title: 'ERP', url: 'https://erp.example/', access: 'readwrite' });
      assert.equal(broker.listAuthorizedTabs().length, 1);
      writeFileSync(controlPath, JSON.stringify({
        version: 1,
        action: 'rotateToken',
        pairingToken: 'exact-rotated-token-abcdef',
        targetPid: process.pid,
        at: '2027-01-02T12:00:01.000Z',
      }), 'utf8');
      await host.sync();
      assert.equal(readBridgePortFile(dir)?.pairingToken, 'exact-rotated-token-abcdef');
      assert.equal(broker.token, 'exact-rotated-token-abcdef');
      assert.equal(broker.listAuthorizedTabs().length, 0);
      assert.equal(existsSync(controlPath), false);

      // Halt via bridge-control.json, then clearHalt
      writeFileSync(controlPath, JSON.stringify({
        version: 1,
        action: 'halt',
        targetPid: process.pid,
        at: '2027-01-02T12:00:02.000Z',
      }), 'utf8');
      await host.sync();
      assert.equal(broker.isHalted, true);
      assert.equal(existsSync(controlPath), false);

      writeFileSync(controlPath, JSON.stringify({
        version: 1,
        action: 'clearHalt',
        targetPid: process.pid,
        at: '2027-01-02T12:00:03.000Z',
      }), 'utf8');
      await host.sync();
      assert.equal(broker.isHalted, false);
      assert.equal(existsSync(controlPath), false);

      // Persisted halted=true in browser-bridge.json enforces halt on sync
      writeFileSync(prefPath, JSON.stringify({
        version: 1,
        enabled: true,
        allowEval: true,
        ttlMinutes: 30,
        pairingToken: 'exact-rotated-token-abcdef',
        halted: true,
      }), 'utf8');
      await host.sync();
      assert.equal(broker.isHalted, true);

      // Disable via browser-bridge.json -> stops broker and removes port file + owner lock
      writeFileSync(prefPath, JSON.stringify({ version: 1, enabled: false, allowEval: false, ttlMinutes: 30, pairingToken: '', halted: false }), 'utf8');
      await host.sync();
      assert.equal(host.broker(), undefined);
      assert.equal(host.isOwner(), false);
      assert.equal(existsSync(join(dir, BRIDGE_PORT_FILE)), false);
      assert.equal(existsSync(join(dir, BRIDGE_OWNER_LOCK_FILE)), false);
      assert.equal(JSON.parse(readFileSync(prefPath, 'utf8')).enabled, false);
    } finally {
      await host.stop();
    }
  });
});

test('bridgeHost enforces single-owner lock across competing MCP processes and skips foreign targetPid control files', async () => {
  await withTempDir(async dir => {
    const prefPath = join(dir, BROWSER_BRIDGE_PREF_FILE);
    writeFileSync(prefPath, JSON.stringify({
      version: 1,
      enabled: true,
      allowEval: false,
      ttlMinutes: 30,
      pairingToken: 'owner-token-123456',
      halted: false,
    }), 'utf8');

    const alivePids = new Set([1001, 2002]);
    const isPidAlive = (pid: number) => alivePids.has(pid);

    const owner = createBridgeHost({ dataDir: dir, pollMs: 5000, pid: 1001, isPidAlive });
    const shadow = createBridgeHost({ dataDir: dir, pollMs: 5000, pid: 2002, isPidAlive });
    try {
      await owner.sync();
      assert.equal(owner.isOwner(), true);
      const ownerPort = readBridgePortFile(dir)?.port;
      assert.ok(ownerPort);

      // Shadow sees live owner lock -> does NOT start a second broker or overwrite bridge-port.json
      await shadow.sync();
      assert.equal(shadow.isOwner(), false);
      assert.equal(shadow.broker(), undefined);
      assert.equal(readBridgePortFile(dir)?.port, ownerPort);

      // Control addressed to owner is NOT consumed by shadow even if shadow syncs first
      const controlPath = join(dir, BRIDGE_CONTROL_FILE);
      writeFileSync(controlPath, JSON.stringify({
        version: 1,
        action: 'halt',
        targetPid: 1001,
        at: '2027-01-02T12:01:00.000Z',
      }), 'utf8');
      await shadow.sync();
      assert.equal(existsSync(controlPath), true);

      // Owner consumes its own control command
      await owner.sync();
      assert.equal(existsSync(controlPath), false);
      assert.equal(owner.broker()?.isHalted, true);

      // Once owner PID dies, shadow reclaims stale lock on next sync
      await owner.stop();
      alivePids.delete(1001);
      await shadow.sync();
      assert.equal(shadow.isOwner(), true);
      assert.ok(shadow.broker()?.running);
    } finally {
      await shadow.stop();
      await owner.stop();
    }
  });
});
