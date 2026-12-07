// tests/appsExpiry.test.ts
// UWP/Store entries have no exe to check, so they used to live in the index forever. Now a successful StartApps scan
// re-checks them: an appId that no longer appears and has not been seen within the TTL is treated as uninstalled.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { saveIndex, loadIndex, scanApps } from '../src/apps/index.ts';
import type { AppIndex, RawScanOutput } from '../src/apps/index.ts';

const DAY = 24 * 60 * 60 * 1000;
function seed(dir: string, apps: AppIndex['apps']): void {
  const index: AppIndex = {
    version: 1, updatedAt: new Date().toISOString(), machine: 'test',
    scan: { mode: 'incremental', startedAt: '', finishedAt: '', durationMs: 0, dirsScanned: 0, exeFound: 0, appEntries: apps.length },
    apps, dirs: {},
  };
  saveIndex(dir, index);
}
const uwp = (name: string, appId: string, lastSeen: string): AppIndex['apps'][number] =>
  ({ id: appId, name, source: 'start-apps', appId, lastSeen, exists: true });
const l1 = (startApps: { name: string; appId: string }[]): RawScanOutput => ({ startApps });

test('a stale appId entry the scan no longer reports is expired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apps-expiry-'));
  try {
    const old = new Date(Date.now() - 30 * DAY).toISOString();
    seed(dir, [uwp('旧商店应用', 'Old.Store_abc!App', old), uwp('仍在的应用', 'Live.Store_abc!App', old)]);
    // The scan now only reports the still-installed app.
    const index = await scanApps({ dataDir: dir, powershell: () => JSON.stringify(l1([{ name: '仍在的应用', appId: 'Live.Store_abc!App' }])), programRoots: [] });
    assert.equal(index.apps.some(entry => entry.appId === 'Old.Store_abc!App'), false, 'the uninstalled app is gone');
    assert.equal(index.apps.some(entry => entry.appId === 'Live.Store_abc!App'), true, 'the still-listed app stays');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a missing appId entry seen recently is kept (TTL not elapsed)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apps-expiry-'));
  try {
    const recent = new Date(Date.now() - 1 * DAY).toISOString();
    seed(dir, [uwp('刚装的应用', 'Recent.Store_abc!App', recent)]);
    // A scan that briefly omits it (Store update, transient) must not delete an app seen yesterday.
    const index = await scanApps({ dataDir: dir, powershell: () => JSON.stringify(l1([])), programRoots: [] });
    assert.equal(index.apps.some(entry => entry.appId === 'Recent.Store_abc!App'), true, 'within TTL it survives a missed scan');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('nothing expires when the StartApps scan fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apps-expiry-'));
  try {
    const old = new Date(Date.now() - 60 * DAY).toISOString();
    seed(dir, [uwp('旧应用', 'Old.Store_abc!App', old)]);
    // L1 throws: the helper could not run, so the index must not be pruned on missing evidence.
    const index = await scanApps({ dataDir: dir, powershell: () => { throw new Error('scan-apps.ps1 failed'); }, programRoots: [] });
    assert.equal(index.apps.some(entry => entry.appId === 'Old.Store_abc!App'), true, 'a failed scan proves nothing and expires nothing');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an appId entry with an exe is checked by the exe, not the TTL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apps-expiry-'));
  try {
    const old = new Date(Date.now() - 60 * DAY).toISOString();
    seed(dir, [{ id: 'with-exe', name: '带 exe 的应用', source: 'start-apps', appId: 'X.Y!App', exe: join(dir, 'gone.exe'), lastSeen: old, exists: true }]);
    const index = await scanApps({ dataDir: dir, powershell: () => JSON.stringify(l1([])), programRoots: [] });
    assert.equal(index.apps.some(entry => entry.name === '带 exe 的应用'), false, 'a missing exe drops the entry regardless of appId');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the carried index is written back, so the expiry is durable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apps-expiry-'));
  try {
    const old = new Date(Date.now() - 30 * DAY).toISOString();
    seed(dir, [uwp('旧应用', 'Old.Store_abc!App', old)]);
    await scanApps({ dataDir: dir, powershell: () => JSON.stringify(l1([])), programRoots: [] });
    const reloaded = loadIndex(dir)!;
    assert.equal(reloaded.apps.some(entry => entry.appId === 'Old.Store_abc!App'), false, 'the pruned index is what got saved');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
