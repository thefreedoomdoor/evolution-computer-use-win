import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatDoctorReport, redactText, runDoctor } from '../src/doctor.ts';
import { BRIDGE_PORT_FILE, BRIDGE_STATE_FILE } from '../src/browser/bridgeBroker.ts';
import { BROWSER_BRIDGE_PREF_FILE } from '../src/browser/bridgeHost.ts';
import { writeRoutinesConfig } from '../src/routines/store.ts';

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-doctor-'));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('doctor summarizes runtime/bridge/routines and strictly redacts tokens and secrets', async () => {
  await withTempDir(async dir => {
    const secretToken = 'SUPER_SECRET_PAIRING_TOKEN_99999';
    writeFileSync(join(dir, BROWSER_BRIDGE_PREF_FILE), JSON.stringify({
      version: 1,
      enabled: true,
      allowEval: false,
      ttlMinutes: 30,
      pairingToken: secretToken,
      halted: false,
    }), 'utf8');
    writeFileSync(join(dir, BRIDGE_PORT_FILE), JSON.stringify({
      version: 1,
      host: '127.0.0.1',
      port: 54321,
      path: '/bridge',
      pairingToken: secretToken,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }), 'utf8');
    writeFileSync(join(dir, BRIDGE_STATE_FILE), JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      port: 54321,
      connected: true,
      halted: false,
      tabs: [{ id: '1', title: 'T', origin: 'https://a.example', access: 'readonly', locked: false }],
    }), 'utf8');
    writeRoutinesConfig(dir, {
      schemaVersion: 1,
      version: 1,
      enabled: true,
      maxConcurrentRuns: 2,
      jobs: [{
        id: 'j1',
        procedure: 'a/b',
        schedule: { kind: 'interval', minutes: 30 },
        targetMode: 'isolated-browser',
        enabled: true,
        timeoutSec: 60,
        maxConsecutiveFailures: 3,
        catchUp: 'once',
      }],
    });

    const report = runDoctor({
      dataDir: dir,
      version: '1.0.0',
      nodeVersion: 'v22.16.0',
      faults: ['request failed api_key=abc12345'],
      runtimeStatusImpl: () => ({ state: 'ready', source: 'bundled', binary: 'headless_shell', version: '159.0.8154.112' }),
    });
    assert.equal(report.ok, true);
    assert.equal(report.schemaVersion, 1);
    const json = JSON.stringify(report);
    const text = formatDoctorReport(report);
    assert.equal(json.includes(secretToken), false);
    assert.equal(text.includes(secretToken), false);
    assert.equal(json.includes('abc12345'), false);
    assert.equal(text.includes('127.0.0.1:54321'), true);
    assert.equal(redactText('pairingToken="xyz"'), 'pairingToken=[redacted]');

    // Old Node version marks doctor report as not ok
    const badNode = runDoctor({
      dataDir: dir,
      nodeVersion: 'v20.11.0',
      runtimeStatusImpl: () => ({ state: 'missing', source: 'bundled', binary: null, version: null, detail: 'missing chromium' }),
    });
    assert.equal(badNode.ok, false);
    assert.equal(badNode.summary.error, 1);
  });
});
