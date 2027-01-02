import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Procedure } from '../src/procedures/format.ts';
import {
  ROUTINES_CONTROL_FILE,
  addRepairTicket,
  listRoutineRuns,
  readRepairTickets,
  readRoutinesConfig,
  writeRoutinesConfig,
} from '../src/routines/store.ts';
import { ROUTINES_OWNER_LOCK_FILE, createRoutineHost } from '../src/routines/host.ts';
import { createComputerUse } from '../src/computer.ts';
import type { Browser } from '../src/browser/browser.ts';

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-routine-host-'));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const PROC: Procedure = {
  name: '巡检',
  category: 'ops',
  description: 'health check',
  params: {},
  steps: [{ open: 'https://example.test' }],
  onAlarm: true,
};

test('routineHost stays idle when disabled and enforces single-owner lock + runNow consumption when enabled', async () => {
  await withTempDir(async dir => {
    const alive = new Set([101, 202]);
    let runs = 0;

    const owner = createRoutineHost({
      dataDir: dir,
      pid: 101,
      isPidAlive: p => alive.has(p),
      loadProcedure: p => p === 'ops/巡检' ? PROC : undefined,
      execute: async () => { runs += 1; return { ok: true, summary: `ok-${runs}` }; },
    });
    const shadow = createRoutineHost({
      dataDir: dir,
      pid: 202,
      isPidAlive: p => alive.has(p),
      loadProcedure: p => p === 'ops/巡检' ? PROC : undefined,
      execute: async () => { runs += 100; return { ok: true, summary: 'shadow' }; },
    });

    try {
      // Disabled -> zero lock, zero runs
      await owner.sync();
      assert.equal(owner.isOwner(), false);
      assert.equal(existsSync(join(dir, ROUTINES_OWNER_LOCK_FILE)), false);

      writeRoutinesConfig(dir, {
        schemaVersion: 1,
        version: 1,
        enabled: true,
        maxConcurrentRuns: 2,
        jobs: [{
          id: 'health',
          procedure: 'ops/巡检',
          schedule: { kind: 'interval', minutes: 60 },
          targetMode: 'isolated-browser',
          enabled: true,
          timeoutSec: 30,
          maxConsecutiveFailures: 2,
          catchUp: 'once',
        }],
      });

      await owner.sync();
      assert.equal(owner.isOwner(), true);
      await shadow.sync();
      assert.equal(shadow.isOwner(), false);

      // Control runNow consumed strictly by owner
      const ctrl = join(dir, ROUTINES_CONTROL_FILE);
      writeFileSync(ctrl, JSON.stringify({
        version: 1,
        action: 'runNow',
        jobId: 'health',
        at: '2027-01-02T15:00:00.000Z',
      }), 'utf8');

      await shadow.sync();
      assert.equal(existsSync(ctrl), true);
      assert.equal(runs, 0);

      await owner.sync();
      assert.equal(existsSync(ctrl), false);
      assert.equal(runs, 1);
      assert.equal(listRoutineRuns(dir, 'health').length, 1);

      // Owner exits -> shadow reclaims lock
      owner.stop();
      alive.delete(101);
      await shadow.sync();
      assert.equal(shadow.isOwner(), true);
    } finally {
      shadow.stop();
      owner.stop();
    }
  });
});

test('computer.call(procedure_save) resolves open repair ticket and clears pausedReason end-to-end', async () => {
  await withTempDir(async dir => {
    const fakeBrowser = {
      run: async (fn: (page: unknown, signal: AbortSignal) => Promise<unknown>) => fn({ takeDialogs: () => [] }, new AbortController().signal),
      scratch: async (fn: (page: unknown, signal: AbortSignal) => Promise<unknown>) => fn({ takeDialogs: () => [] }, new AbortController().signal),
      status: () => ({ state: 'stopped' as const, binary: null }),
      show: async () => {},
      stop: () => {},
    } as unknown as Browser;

    writeRoutinesConfig(dir, {
      schemaVersion: 1,
      version: 1,
      enabled: false,
      maxConcurrentRuns: 2,
      jobs: [{
        id: 'order-job',
        procedure: 'ops/order-check',
        schedule: { kind: 'interval', minutes: 30 },
        targetMode: 'isolated-browser',
        enabled: false,
        timeoutSec: 30,
        maxConsecutiveFailures: 2,
        catchUp: 'once',
        pausedReason: '连续失败 2 次已自动熔断（待修复工单 t-e2e-1）',
      }],
    });
    addRepairTicket(dir, {
      id: 't-e2e-1',
      jobId: 'order-job',
      procedure: 'ops/order-check',
      createdAt: '2027-01-02T15:00:00.000Z',
      status: 'open',
      consecutiveFailures: 2,
      error: '找不到表格',
      artifactPath: join(dir, 'routines-runs', 'order-job', 'fail.json'),
    });

    const computer = createComputerUse({ dataDir: dir, browser: fakeBrowser, messages: false, inbox: false });
    try {
      // Save v1 via real tool call using `json` (the documented parameter)
      const save1 = await computer.call('procedure_save', {
        json: JSON.stringify({
          name: 'order-check',
          category: 'ops',
          description: 'repaired check',
          params: {},
          steps: [{ open: 'https://example.test/orders' }],
          onAlarm: true,
        }),
      });
      assert.match(save1.text, /已保存 ops\/order-check（第 1 版）/);

      const tickets = readRepairTickets(dir);
      assert.equal(tickets[0]!.status, 'resolved');
      assert.equal(tickets[0]!.resolvedVersion, 1);
      assert.equal(readRoutinesConfig(dir).jobs[0]!.pausedReason, undefined);
    } finally {
      computer.stop();
    }
  });
});
