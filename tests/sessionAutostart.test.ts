// tests/sessionAutostart.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUTOSTART_RESTORE_ATTEMPTS,
  AUTOSTART_SCRIPT_PATH,
  AUTOSTART_SNAPSHOT_VERSION,
  HKCU_RUN_KEY,
  HKCU_STARTUP_APPROVED_RUN_KEY,
  HKCU_STARTUP_APPROVED_STARTUP_FOLDER_KEY,
  HKLM_RUN_KEY,
  applyIsolation,
  autostartSnapshotPath,
  autostartStoreDir,
  beginAutostartIsolation,
  endAutostartIsolation,
  isWhitelistedAutostartEntry,
  isProcessAlive,
  parseAutostartSnapshot,
  planIsolation,
  recoverStaleAutostartIsolations,
  recoverStaleAutostartStores,
  restoreIsolation,
  scanAutostart,
  startupApprovedStatus,
  writeAutostartSnapshot,
} from '../src/desktop/sessionAutostart.ts';
import type { AutostartRawSnapshot, AutostartScriptRequest, AutostartSnapshot } from '../src/desktop/sessionAutostart.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-autostart-'));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const b64 = (...values: number[]): string => Buffer.from(values).toString('base64');
const ENABLED_FLAG = b64(2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
const DISABLED_FLAG = b64(3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

function emptyRaw(overrides: AutostartRawSnapshot = {}): AutostartRawSnapshot {
  return {
    userRun: [], userRunOnce: [], userStartupFolder: [],
    approvedRun: [], approvedStartupFolder: [],
    machineRun: [], machineRunOnce: [], machineStartupFolder: [],
    scheduledTasks: [], services: [], uwpStartupTasks: [],
    ...overrides,
  };
}

function candidateRaw(names: string[] = ['MilkApp']): AutostartRawSnapshot {
  return emptyRaw({ userRun: names.map((name) => ({ name, command: 'C:\\Apps\\' + name + '.exe' })) });
}

function okRunner(rawData: AutostartRawSnapshot, calls: AutostartScriptRequest[]): (request: AutostartScriptRequest) => Record<string, unknown> {
  return (request) => {
    calls.push(request);
    if (request.action === 'enumerate') return rawData as unknown as Record<string, unknown>;
    const payload = request.payload as { items?: Array<{ id?: string }> } | undefined;
    const items = payload?.items ?? [];
    return { ok: true, results: items.map((item) => ({ id: item.id, ok: true })) };
  };
}

test('scanAutostart lists enabled non-whitelisted HKCU Run values as reversible candidates', () => {
  const report = scanAutostart(emptyRaw({
    userRun: [{ name: 'MilkApp', command: 'C:\\Apps\\milk.exe' }],
    approvedRun: [{ name: 'MILKAPP', bytes: ENABLED_FLAG }],
  }));
  assert.equal(report.candidates.length, 1);
  const c = report.candidates[0];
  assert.equal(c.kind, 'hkcu-run');
  assert.equal(c.id, 'hkcu-run:MilkApp');
  assert.equal(c.path, HKCU_RUN_KEY + '\\MilkApp');
  assert.equal(c.displayName, 'MilkApp');
  assert.equal(c.command, 'C:\\Apps\\milk.exe');
  assert.equal(c.originalEnabled, true);
  assert.equal(c.disableVia, 'startup-approved');
  assert.equal(c.approvedKey, HKCU_STARTUP_APPROVED_RUN_KEY);
  assert.equal(c.approvedName, 'MilkApp');
  assert.equal(c.approvedBefore, ENABLED_FLAG);
  assert.deepEqual(report.skipped, []);
  assert.deepEqual(report.reportOnly, []);
  assert.deepEqual(report.warnings, []);
});

test('scanAutostart maps a Startup folder .lnk to a candidate with the StartupFolder approval key', () => {
  const report = scanAutostart(emptyRaw({
    userStartupFolder: [{ name: 'StartTool.lnk', path: 'C:\\Users\\me\\Startup\\StartTool.lnk' }],
  }));
  assert.equal(report.candidates.length, 1);
  const c = report.candidates[0];
  assert.equal(c.kind, 'startup-folder');
  assert.equal(c.id, 'startup-folder:StartTool.lnk');
  assert.equal(c.path, 'C:\\Users\\me\\Startup\\StartTool.lnk');
  assert.equal(c.approvedKey, HKCU_STARTUP_APPROVED_STARTUP_FOLDER_KEY);
  assert.equal(c.approvedBefore, null);
});

test('scanAutostart skips whitelisted, already-disabled and unknown StartupApproved entries', () => {
  const report = scanAutostart(emptyRaw({
    userRun: [
      { name: 'SecurityHealth', command: 'C:\\Windows\\System32\\SecurityHealthSystray.exe' },
      { name: 'OffApp', command: 'C:\\Apps\\off.exe' },
      { name: 'WeirdApp', command: 'C:\\Apps\\weird.exe' },
    ],
    approvedRun: [
      { name: 'OffApp', bytes: DISABLED_FLAG },
      { name: 'WeirdApp', bytes: b64(1, 0, 0) },
    ],
  }));
  assert.equal(report.candidates.length, 0);
  assert.deepEqual(report.skipped.map((s) => s.reason), ['whitelisted', 'already-disabled', 'startup-approved-unknown']);
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0], /WeirdApp/);
});

test('scanAutostart never treats RunOnce as a candidate', () => {
  const report = scanAutostart(emptyRaw({ userRunOnce: [{ name: 'OnceUp', command: 'C:\\Apps\\once.exe' }] }));
  assert.equal(report.candidates.length, 0);
  assert.deepEqual(report.skipped.map((s) => s.reason), ['runonce-no-reversible-switch']);
  assert.equal(report.skipped[0].kind, 'hkcu-runonce');
  assert.match(report.skipped[0].path, /RunOnce\\OnceUp$/);
});

test('scanAutostart only reports machine, task, service and UWP sources', () => {
  const report = scanAutostart(emptyRaw({
    machineRun: [{ name: 'MachineApp', command: 'C:\\m.exe' }],
    machineRunOnce: [{ name: 'MachineOnce', command: 'C:\\m1.exe' }],
    machineStartupFolder: [{ name: 'Common.lnk', path: 'C:\\ProgramData\\Startup\\Common.lnk' }],
    scheduledTasks: [{ name: 'TaskA', path: '\\Microsoft\\', enabled: true }],
    services: [{ name: 'svc-a', displayName: 'Svc A', startMode: 'Auto' }],
    uwpStartupTasks: [{ name: 'Uwp', command: 'UwpApp' }],
  }));
  assert.equal(report.candidates.length, 0);
  assert.deepEqual(report.reportOnly.map((i) => i.kind), ['machine-run', 'machine-runonce', 'machine-startup-folder', 'scheduled-task', 'service', 'uwp-startup']);
  assert.deepEqual(report.reportOnly.map((i) => i.reason), ['machine-level-report-only', 'machine-level-report-only', 'machine-level-report-only', 'scheduled-task-report-only', 'service-not-touched', 'uwp-startup-p2-report-only']);
  assert.equal(report.reportOnly[0].path, HKLM_RUN_KEY + '\\MachineApp');
});

test('scanAutostart handles null and empty scan data without throwing', () => {
  assert.deepEqual(scanAutostart(null), { candidates: [], skipped: [], reportOnly: [], warnings: ['autostart 扫描结果为空'] });
  assert.deepEqual(scanAutostart(undefined), { candidates: [], skipped: [], reportOnly: [], warnings: ['autostart 扫描结果为空'] });
  const empty = scanAutostart({});
  assert.deepEqual(empty, { candidates: [], skipped: [], reportOnly: [], warnings: [] });
});

test('startupApprovedStatus reads the first byte and treats a missing value as enabled', () => {
  assert.equal(startupApprovedStatus(null), 'enabled');
  assert.equal(startupApprovedStatus(undefined), 'enabled');
  assert.equal(startupApprovedStatus(ENABLED_FLAG), 'enabled');
  assert.equal(startupApprovedStatus(DISABLED_FLAG), 'disabled');
  assert.equal(startupApprovedStatus(b64(1, 0, 0)), 'unknown');
  assert.equal(startupApprovedStatus(''), 'unknown');
});

test('isWhitelistedAutostartEntry matches by display name or command path', () => {
  assert.equal(isWhitelistedAutostartEntry('SecurityHealth'), true);
  assert.equal(isWhitelistedAutostartEntry('ctfmon.exe'), true);
  assert.equal(isWhitelistedAutostartEntry('Windows Defender'), true);
  assert.equal(isWhitelistedAutostartEntry('Notepad'), false);
  assert.equal(isWhitelistedAutostartEntry('Whatever', 'C:\\Windows\\System32\\ctfmon.exe'), true);
  assert.equal(isWhitelistedAutostartEntry('Whatever', 'C:\\Windows\\System32\\SecurityHealthSystray.exe'), true);
});

test('planIsolation produces the exact version 1 snapshot record shape', () => {
  const report = scanAutostart(candidateRaw());
  const snapshot = planIsolation(report, { createdAt: 1234, pid: 77, sessionId: 's-1' });
  assert.deepEqual(snapshot, {
    version: AUTOSTART_SNAPSHOT_VERSION,
    createdAt: 1234,
    pid: 77,
    sessionId: 's-1',
    state: 'prepared',
    items: [{
      kind: 'hkcu-run',
      id: 'hkcu-run:MilkApp',
      path: HKCU_RUN_KEY + '\\MilkApp',
      displayName: 'MilkApp',
      originalEnabled: true,
      changed: false,
      approvedKey: HKCU_STARTUP_APPROVED_RUN_KEY,
      approvedName: 'MilkApp',
      approvedBefore: null,
    }],
  });
});

test('beginAutostartIsolation writes the snapshot, disables candidates and marks active', () => {
  const dir = temp();
  const calls: AutostartScriptRequest[] = [];
  const result = beginAutostartIsolation({
    dataDir: dir, sessionId: 'sess-1', pid: 4242, createdAt: 1000, id: 'snap-a',
    runScript: okRunner(candidateRaw(), calls),
  });
  assert.equal(result.id, 'snap-a');
  assert.equal(result.snapshotPath, join(autostartStoreDir(dir), 'snap-a.json'));
  assert.equal(result.snapshot?.state, 'active');
  assert.deepEqual(result.changed, ['hkcu-run:MilkApp']);
  assert.deepEqual(result.failed, []);
  assert.equal(result.skippedCount, 0);
  assert.equal(result.summary, '已临时禁用 1 项开机自启（跳过 0 项系统项）');
  assert.deepEqual(result.warnings, []);
  const onDisk = JSON.parse(readFileSync(result.snapshotPath, 'utf8')) as AutostartSnapshot;
  assert.equal(onDisk.version, AUTOSTART_SNAPSHOT_VERSION);
  assert.equal(onDisk.createdAt, 1000);
  assert.equal(onDisk.pid, 4242);
  assert.equal(onDisk.sessionId, 'sess-1');
  assert.equal(onDisk.state, 'active');
  assert.equal(onDisk.items.length, 1);
  assert.equal(onDisk.items[0].changed, true);
  assert.equal(onDisk.items[0].originalEnabled, true);
  assert.equal(onDisk.items[0].approvedBefore, null);
  assert.deepEqual(calls.map((c) => c.action), ['enumerate', 'disable']);
  const disable = calls[1].payload as { items: Array<Record<string, unknown>> };
  assert.equal(disable.items.length, 1);
  assert.equal(disable.items[0].id, 'hkcu-run:MilkApp');
  assert.equal('originalEnabled' in disable.items[0], false);
  assert.equal('changed' in disable.items[0], false);
  assert.equal(disable.items[0].approvedBefore, null);
  assert.deepEqual(readdirSync(autostartStoreDir(dir)), ['snap-a.json']);
});

test('applyIsolation invokes the write callback after each success (immediate changed:true writeback)', () => {
  const snapshot = planIsolation(scanAutostart(candidateRaw(['First', 'Second'])), { createdAt: 1, pid: 2, sessionId: 's' });
  const seen: number[] = [];
  const calls: AutostartScriptRequest[] = [];
  const report = applyIsolation(snapshot, { runScript: okRunner(emptyRaw(), calls) }, (current) => {
    seen.push(current.items.filter((i) => i.changed).length);
  });
  assert.deepEqual(report.changed, ['hkcu-run:First', 'hkcu-run:Second']);
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(snapshot.items.map((i) => i.changed), [true, true]);
  assert.equal(calls.length, 1);
});

test('applyIsolation never throws when the runner throws', () => {
  const snapshot = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1, pid: 2, sessionId: 's' });
  const report = applyIsolation(snapshot, { runScript: () => { throw new Error('拒绝访问'); } });
  assert.deepEqual(report.changed, []);
  assert.equal(report.failed.length, 1);
  assert.equal(report.failed[0].error, '拒绝访问');
  assert.equal(snapshot.items[0].changed, false);
});

test('beginAutostartIsolation keeps going when enumeration fails (not fatal)', () => {
  const dir = temp();
  const result = beginAutostartIsolation({
    dataDir: dir, sessionId: 's', pid: 1, createdAt: 10, id: 'snap-e',
    runScript: () => { throw new Error('boom'); },
  });
  assert.equal(result.snapshot, null);
  assert.deepEqual(result.changed, []);
  assert.deepEqual(result.failed, []);
  assert.equal(result.summary, '自启枚举失败，未做开机自启隔离');
  assert.ok(result.warnings.includes('自启枚举失败（不致命）：boom'));
  assert.equal(existsSync(result.snapshotPath), false);
});

test('beginAutostartIsolation keeps going when a flag write is denied', () => {
  const dir = temp();
  const result = beginAutostartIsolation({
    dataDir: dir, sessionId: 's', pid: 1, createdAt: 10, id: 'snap-d',
    runScript: (request: AutostartScriptRequest) => {
      if (request.action === 'enumerate') return candidateRaw() as unknown as Record<string, unknown>;
      const items = (request.payload as { items: Array<{ id: string }> }).items;
      return { ok: true, results: items.map((item) => ({ id: item.id, ok: false, error: '拒绝访问' })) };
    },
  });
  assert.deepEqual(result.changed, []);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].error, '拒绝访问');
  assert.equal(result.snapshot?.state, 'prepared');
  assert.equal(existsSync(result.snapshotPath), true);
  assert.equal(result.summary, '已临时禁用 0 项开机自启（跳过 0 项系统项）');
});

test('beginAutostartIsolation reports a snapshot write failure without throwing', () => {
  const dir = temp();
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'not a directory', 'utf8');
  const result = beginAutostartIsolation({
    dataDir: blocker, sessionId: 's', pid: 1, createdAt: 10, id: 'snap-b',
    runScript: okRunner(candidateRaw(), []),
  });
  assert.equal(result.summary, '自启快照写入失败，未做开机自启隔离');
  assert.ok(result.warnings.some((w) => w.startsWith('自启快照写入失败（不致命）：')));
  assert.deepEqual(result.changed, []);
});

test('endAutostartIsolation restores changed items, deletes the snapshot, and is idempotent', () => {
  const dir = temp();
  const calls: AutostartScriptRequest[] = [];
  const runner = okRunner(candidateRaw(), calls);
  const begun = beginAutostartIsolation({ dataDir: dir, sessionId: 'sess-1', pid: 4242, createdAt: 1000, id: 'snap-a', runScript: runner });
  const ended = endAutostartIsolation({ dataDir: dir, id: 'snap-a', runScript: runner });
  assert.equal(ended.found, true);
  assert.equal(ended.deleted, true);
  assert.deepEqual(ended.restored, ['hkcu-run:MilkApp']);
  assert.deepEqual(ended.failed, []);
  assert.equal(ended.fault, undefined);
  assert.equal(ended.summary, '已恢复 1 项开机自启');
  assert.equal(existsSync(begun.snapshotPath), false);
  assert.deepEqual(calls.map((c) => c.action), ['enumerate', 'disable', 'restore']);
  const restorePayload = calls[2].payload as { items: Array<Record<string, unknown>> };
  assert.equal(restorePayload.items[0].id, 'hkcu-run:MilkApp');
  assert.equal(restorePayload.items[0].approvedBefore, null);
  const again = endAutostartIsolation({ dataDir: dir, id: 'snap-a', runScript: runner });
  assert.equal(again.found, false);
  assert.equal(again.deleted, false);
  assert.equal(again.summary, '没有待恢复的开机自启快照');
});

test('restoreIsolation retries up to AUTOSTART_RESTORE_ATTEMPTS and clears changed on success', () => {
  const snapshot = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1, pid: 2, sessionId: 's' });
  snapshot.state = 'active';
  snapshot.items[0].changed = true;
  let attempts = 0;
  const report = restoreIsolation(snapshot, {
    runScript: (request: AutostartScriptRequest) => {
      attempts += 1;
      const items = (request.payload as { items: Array<{ id: string }> }).items;
      return { ok: true, results: items.map((item) => ({ id: item.id, ok: attempts >= AUTOSTART_RESTORE_ATTEMPTS })) };
    },
  });
  assert.equal(attempts, AUTOSTART_RESTORE_ATTEMPTS);
  assert.deepEqual(report.restored, ['hkcu-run:MilkApp']);
  assert.deepEqual(report.failed, []);
  assert.equal(report.fault, undefined);
  assert.equal(snapshot.items[0].changed, false);
});

test('restoreIsolation reports a fault after exhausting retries', () => {
  const snapshot = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1, pid: 2, sessionId: 's' });
  snapshot.items[0].changed = true;
  let attempts = 0;
  const report = restoreIsolation(snapshot, {
    runScript: (request: AutostartScriptRequest) => {
      attempts += 1;
      const items = (request.payload as { items: Array<{ id: string }> }).items;
      return { ok: true, results: items.map((item) => ({ id: item.id, ok: false, error: '拒绝访问' })) };
    },
  });
  assert.equal(attempts, AUTOSTART_RESTORE_ATTEMPTS);
  assert.deepEqual(report.restored, []);
  assert.equal(report.failed.length, 1);
  assert.equal(report.failed[0].error, '拒绝访问');
  assert.equal(report.fault, '有 1 项开机自启项未能恢复：' + snapshot.items[0].path);
  assert.equal(snapshot.items[0].changed, true);
});

test('restoreIsolation does nothing when no item is marked changed', () => {
  const snapshot = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1, pid: 2, sessionId: 's' });
  let called = 0;
  const report = restoreIsolation(snapshot, { runScript: () => { called += 1; return { ok: true, results: [] }; } });
  assert.equal(called, 0);
  assert.deepEqual(report, { restored: [], failed: [], warnings: [] });
});

test('parseAutostartSnapshot refuses a record missing originalEnabled instead of guessing', () => {
  const good = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1, pid: 2, sessionId: 's' });
  const raw = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
  delete (raw.items as Array<Record<string, unknown>>)[0].originalEnabled;
  assert.deepEqual(parseAutostartSnapshot(raw), { ok: false, reason: 'items[0].originalEnabled 缺失，拒绝猜测' });
  assert.equal(parseAutostartSnapshot(null).ok, false);
  assert.equal(parseAutostartSnapshot({ ...good, version: 2 }).ok, false);
});

test('endAutostartIsolation keeps a corrupt snapshot file and does not guess', () => {
  const dir = temp();
  const dirPath = autostartStoreDir(dir);
  const p = autostartSnapshotPath(dir, 'broken');
  mkdirSync(dirPath, { recursive: true });
  writeFileSync(p, '{not json', 'utf8');
  let called = 0;
  const result = endAutostartIsolation({ dataDir: dir, id: 'broken', runScript: () => { called += 1; return {}; } });
  assert.equal(result.found, true);
  assert.equal(result.deleted, false);
  assert.ok(result.warnings.some((w) => w.startsWith('开机自启快照无效，保留文件不猜：')));
  assert.equal(existsSync(p), true);
  assert.equal(called, 0);
  assert.ok(existsSync(dirPath));
});

test('endAutostartIsolation deletes a snapshot already marked restored', () => {
  const dir = temp();
  const snap = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1, pid: 2, sessionId: 's' });
  snap.state = 'restored';
  const p = autostartSnapshotPath(dir, 'done');
  writeAutostartSnapshot(p, snap);
  let called = 0;
  const result = endAutostartIsolation({ dataDir: dir, id: 'done', runScript: () => { called += 1; return {}; } });
  assert.equal(result.deleted, true);
  assert.deepEqual(result.restored, []);
  assert.equal(called, 0);
  assert.equal(existsSync(p), false);
});

test('autostartSnapshotPath rejects path traversal ids', () => {
  assert.throws(() => autostartSnapshotPath(temp(), '../escape'), /非法的 autostart 快照 id/);
});

test('recoverStaleAutostartStores restores a dead-pid record and deletes it', () => {
  const dir = temp();
  const snap = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1000, pid: 777, sessionId: 'old' });
  snap.state = 'active';
  snap.items[0].changed = true;
  const p = autostartSnapshotPath(dir, 'autostart-dead');
  writeAutostartSnapshot(p, snap);
  const calls: AutostartScriptRequest[] = [];
  const report = recoverStaleAutostartStores({
    dataDir: dir, pidAlive: () => false, bootTime: 500, now: () => 2000,
    runScript: okRunner(emptyRaw(), calls),
  });
  assert.equal(report.scanned, 1);
  assert.deepEqual(report.restored, ['autostart-dead']);
  assert.deepEqual(report.deleted, ['autostart-dead']);
  assert.deepEqual(report.events, ['autostart-restored-on-startup autostart-dead']);
  assert.equal(existsSync(p), false);
  assert.equal(calls.filter((c) => c.action === 'restore').length, 1);
});

test('recoverStaleAutostartStores skips a record whose pid is alive', () => {
  const dir = temp();
  const snap = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1000, pid: 777, sessionId: 'old' });
  snap.state = 'active';
  snap.items[0].changed = true;
  const p = autostartSnapshotPath(dir, 'autostart-alive');
  writeAutostartSnapshot(p, snap);
  let called = 0;
  const report = recoverStaleAutostartStores({
    dataDir: dir, pidAlive: () => true, bootTime: 500, now: () => 2000,
    runScript: () => { called += 1; return { ok: true, results: [] }; },
  });
  assert.equal(report.scanned, 1);
  assert.deepEqual(report.restored, []);
  assert.deepEqual(report.skipped, [{ file: 'autostart-alive.json', id: 'autostart-alive', reason: 'pid-alive' }]);
  assert.equal(existsSync(p), true);
  assert.equal(called, 0);
});

test('recoverStaleAutostartStores restores a pre-boot record even when the pid is alive', () => {
  const dir = temp();
  const snap = planIsolation(scanAutostart(candidateRaw()), { createdAt: 100, pid: 777, sessionId: 'old' });
  snap.state = 'active';
  snap.items[0].changed = true;
  writeAutostartSnapshot(autostartSnapshotPath(dir, 'autostart-pre-boot'), snap);
  const calls: AutostartScriptRequest[] = [];
  const report = recoverStaleAutostartStores({
    dataDir: dir, pidAlive: () => true, bootTime: 500, now: () => 2000,
    runScript: okRunner(emptyRaw(), calls),
  });
  assert.deepEqual(report.restored, ['autostart-pre-boot']);
  assert.equal(report.skipped.length, 0);
  assert.equal(calls.filter((c) => c.action === 'restore').length, 1);
});

test('recoverStaleAutostartStores reports a corrupt file and leaves it alone', () => {
  const dir = temp();
  const bad = join(autostartStoreDir(dir), 'autostart-broken.json');
  mkdirSync(autostartStoreDir(dir), { recursive: true });
  writeFileSync(bad, '{not json', 'utf8');
  const report = recoverStaleAutostartStores({ dataDir: dir, pidAlive: () => false, bootTime: 500, now: () => 2000 });
  assert.equal(report.scanned, 1);
  assert.ok(report.warnings.some((w) => w.startsWith('跳过坏快照 autostart-broken.json：')));
  assert.equal(existsSync(bad), true);
  assert.deepEqual(report.restored, []);
});

test('recoverStaleAutostartStores deletes a record already marked restored and reports an empty store', () => {
  const dir = temp();
  const snap = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1, pid: 2, sessionId: 's' });
  snap.state = 'restored';
  const p = autostartSnapshotPath(dir, 'autostart-done');
  writeAutostartSnapshot(p, snap);
  const report = recoverStaleAutostartStores({ dataDir: dir, pidAlive: () => false, bootTime: 500, now: () => 2000 });
  assert.deepEqual(report.deleted, ['autostart-done']);
  assert.deepEqual(report.restored, []);
  assert.equal(existsSync(p), false);
  const empty = recoverStaleAutostartStores({ dataDir: temp(), pidAlive: () => false, bootTime: 500, now: () => 2000 });
  assert.equal(empty.scanned, 0);
  assert.deepEqual(empty.warnings, []);
  assert.deepEqual(empty.restored, []);
});

test('recoverStaleAutostartStores reports a failed restore and keeps the file', () => {
  const dir = temp();
  const snap = planIsolation(scanAutostart(candidateRaw()), { createdAt: 1000, pid: 777, sessionId: 'old' });
  snap.state = 'active';
  snap.items[0].changed = true;
  const p = autostartSnapshotPath(dir, 'autostart-fail');
  writeAutostartSnapshot(p, snap);
  const report = recoverStaleAutostartStores({
    dataDir: dir, pidAlive: () => false, bootTime: 500, now: () => 2000,
    runScript: () => ({ ok: true, results: [{ id: 'hkcu-run:MilkApp', ok: false, error: '拒绝访问' }] }),
  });
  assert.equal(report.faults.length, 1);
  assert.match(report.faults[0], /未能恢复/);
  assert.deepEqual(report.restored, []);
  assert.equal(existsSync(p), true);
});

test('recoverStaleAutostartIsolations is an alias with the same result shape', () => {
  const report = recoverStaleAutostartIsolations({ dataDir: temp(), pidAlive: () => false, bootTime: 0, now: () => 1 });
  assert.equal(report.scanned, 0);
  assert.deepEqual(report.events, []);
});

test('isProcessAlive treats the current process as alive and invalid pids as dead', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
});

test('session-autostart.ps1 is pure ASCII and declares the three actions', () => {
  const text = readFileSync(AUTOSTART_SCRIPT_PATH, 'utf8');
  for (let i = 0; i < text.length; i += 1) assert.ok(text.charCodeAt(i) < 128, 'non-ASCII at ' + i);
  assert.ok(text.length > 2000);
  assert.ok(text.includes("ValidateSet('enumerate', 'disable', 'restore')"));
  assert.ok(text.includes('$PayloadBase64'));
  assert.ok(text.includes('StartupApproved'));
  assert.ok(text.includes('StartupApproved\\Run'));
  assert.ok(text.includes('StartupApproved\\StartupFolder'));
});

test('session-autostart.ps1 safety guard never deletes autostart sources or writes machine config', () => {
  const text = readFileSync(AUTOSTART_SCRIPT_PATH, 'utf8');
  for (const forbidden of ['Remove-Item', 'Set-ItemProperty', 'New-ItemProperty', 'Remove-ItemProperty', 'Set-Service', 'Stop-Service', 'Start-Service', 'Set-ScheduledTask', 'Disable-ScheduledTask', 'Enable-ScheduledTask', 'schtasks', 'shutdown', 'Restart-Computer']) {
    assert.equal(text.includes(forbidden), false, 'forbidden token: ' + forbidden);
  }
  assert.equal((text.match(/DeleteValue/g) ?? []).length, 1);
  const deleteLine = text.split('\n').find((l) => l.includes('DeleteValue')) ?? '';
  assert.ok(deleteLine.includes('$key.DeleteValue($valueName, $false)'));
  assert.ok(text.includes('$script:ApprovedKeys = @($script:HkcuApprovedRunKey, $script:HkcuApprovedStartupFolderKey)'));
  assert.ok(text.includes('Read-ApprovedSubKey'));
});

test('session-autostart.ps1 parses with zero PowerShell AST errors', (t) => {
  if (process.platform !== 'win32') { t.skip('non-Windows'); return; }
  const candidates = [
    join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    join(process.env.windir ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ];
  const ps = candidates.find((p) => existsSync(p));
  if (!ps) { t.skip('powershell.exe not found'); return; }
  const command = '$tokens = $null; $errors = $null; [System.Management.Automation.Language.Parser]::ParseFile(' + JSON.stringify(AUTOSTART_SCRIPT_PATH) + ', [ref]$tokens, [ref]$errors) | Out-Null; Write-Output ("AST_ERRORS=" + $errors.Count); $errors | ForEach-Object { Write-Output $_.Message }';
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /AST_ERRORS=0/);
});
