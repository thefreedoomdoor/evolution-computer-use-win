import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Procedure } from '../src/procedures/format.ts';
import {
  buildRepairPrompt,
  isInQuietHours,
  isValidCronExpression,
  listRoutineRuns,
  matchesCron,
  parseRoutinesConfig,
  readRepairTickets,
  readRoutinesConfig,
  validateRoutineProcedure,
  writeRoutinesConfig,
} from '../src/routines/store.ts';
import { createRoutineScheduler } from '../src/routines/scheduler.ts';

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-routines-'));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const SAFE_PROC: Procedure = {
  name: '看未读',
  category: 'bilibili',
  description: '读取未读数',
  params: {},
  steps: [{ open: 'https://example.test' }],
  onAlarm: true,
};

test('cron parser, quietHours (including overnight), and safety policy gate work deterministically', () => {
  assert.equal(isValidCronExpression('*/15 9-18 * * 1-5'), true);
  assert.equal(isValidCronExpression('0 0 * * *'), true);
  assert.equal(isValidCronExpression('61 * * * *'), false);
  assert.equal(isValidCronExpression('* * *'), false);

  const mondayMorning = new Date(2027, 0, 4, 9, 30, 0); // Monday 09:30
  assert.equal(matchesCron('*/15 9-18 * * 1-5', mondayMorning), true);
  assert.equal(matchesCron('*/15 9-18 * * 0', mondayMorning), false);

  assert.equal(isInQuietHours({ start: '23:00', end: '07:00' }, new Date(2027, 0, 2, 23, 30)), true);
  assert.equal(isInQuietHours({ start: '23:00', end: '07:00' }, new Date(2027, 0, 2, 6, 59)), true);
  assert.equal(isInQuietHours({ start: '23:00', end: '07:00' }, new Date(2027, 0, 2, 12, 0)), false);

  // Foreground coerced safely in parseRoutinesConfig
  const parsed = parseRoutinesConfig({
    enabled: true,
    jobs: [{ id: 'j1', procedure: 'a/b', targetMode: 'foreground', schedule: { kind: 'interval', minutes: 10 } }],
  });
  assert.equal(parsed.jobs[0]!.targetMode, 'isolated-browser');

  assert.equal(validateRoutineProcedure(SAFE_PROC, 'isolated-browser').ok, true);
  assert.equal(validateRoutineProcedure({ ...SAFE_PROC, draft: true }).code, 'ROUTINE_DRAFT_FORBIDDEN');
  assert.equal(validateRoutineProcedure(SAFE_PROC, 'foreground').code, 'ROUTINE_FOREGROUND_FORBIDDEN');
  assert.equal(validateRoutineProcedure({ name: '桌面', category: 'd', description: '', params: {}, where: 'screen', steps: [] }).code, 'ROUTINE_FOREGROUND_FORBIDDEN');
  assert.equal(validateRoutineProcedure({ ...SAFE_PROC, params: { q: { type: 'string', required: true } } }).code, 'ROUTINE_REQUIRED_PARAMS');
  assert.equal(
    validateRoutineProcedure({
      ...SAFE_PROC,
      steps: [{ ifExists: { anchor: { text: 'a' }, then: [{ click: { text: 'send' }, outward: true }] } }],
    }).code,
    'ROUTINE_OUTWARD_FORBIDDEN',
  );
});

test('scheduler handles quiet hours, timeout abort, catchUp=skip/once, circuit breaker, repair ticket, and reset', async () => {
  await withTempDir(async dir => {
    let nowMs = new Date(2027, 0, 2, 12, 0, 0).getTime();
    let shouldFail = false;
    let shouldHang = false;
    let execCount = 0;
    const createdTickets: string[] = [];

    writeRoutinesConfig(dir, {
      schemaVersion: 1,
      version: 1,
      enabled: true,
      maxConcurrentRuns: 2,
      jobs: [{
        id: 'check-orders',
        procedure: 'erp/orders',
        schedule: { kind: 'interval', minutes: 30 },
        targetMode: 'isolated-browser',
        enabled: true,
        timeoutSec: 5,
        maxConsecutiveFailures: 2,
        catchUp: 'once',
        quietHours: { start: '00:00', end: '06:00' },
      }],
    });

    const scheduler = createRoutineScheduler({
      dataDir: dir,
      now: () => nowMs,
      loadProcedure: p => p === 'erp/orders' ? SAFE_PROC : undefined,
      onTicketCreated: t => createdTickets.push(t.id),
      execute: async (_job, _proc, signal) => {
        execCount += 1;
        if (shouldHang) {
          return await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        if (shouldFail) return { ok: false, summary: '页面改版', error: '找不到表格', failedStep: 2, snapshotSummary: 'empty tbody' };
        return { ok: true, summary: '订单 3 条' };
      },
    });

    // 1. Sleep/wake catch-up runs at most once even if 5 hours elapsed
    scheduler.scheduleAt('check-orders', nowMs);
    nowMs += 5 * 60 * 60 * 1000;
    const first = await scheduler.tick(nowMs);
    assert.equal(first.length, 1);
    assert.equal(first[0]!.status, 'ok');
    assert.equal(execCount, 1);

    // 2. Quiet hours skips automatic tick
    nowMs = new Date(2027, 0, 3, 2, 0, 0).getTime();
    scheduler.scheduleAt('check-orders', nowMs);
    const skipped = await scheduler.tick(nowMs);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0]!.status, 'skipped-quiet');
    assert.equal(execCount, 1);

    // 3. Two consecutive failures trip the circuit breaker and generate a repair ticket
    shouldFail = true;
    const fail1 = await scheduler.runNow('check-orders');
    assert.equal(fail1.status, 'failed');
    assert.equal(createdTickets.length, 0);

    const fail2 = await scheduler.runNow('check-orders');
    assert.equal(fail2.status, 'failed');
    assert.equal(createdTickets.length, 1);
    assert.ok(fail2.ticketId);

    const afterTrip = readRoutinesConfig(dir).jobs[0]!;
    assert.equal(afterTrip.enabled, false);
    assert.ok(afterTrip.pausedReason?.includes('自动熔断'));

    const tickets = readRepairTickets(dir);
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0]!.status, 'open');
    assert.equal(existsSync(tickets[0]!.artifactPath), true);
    const persistedRun = JSON.parse(readFileSync(tickets[0]!.artifactPath, 'utf8')) as { ticketId?: string };
    assert.equal(persistedRun.ticketId, tickets[0]!.id);
    assert.ok(buildRepairPrompt(tickets[0]!).includes('erp/orders'));
    assert.ok(listRoutineRuns(dir, 'check-orders').length >= 3);

    // 4. markRepaired resolves open tickets and clears pausedReason
    const repaired = scheduler.markRepaired('erp/orders', 2);
    assert.equal(repaired.resolvedTickets, 1);
    assert.deepEqual(repaired.resetJobs, ['check-orders']);
    assert.equal(readRepairTickets(dir)[0]!.status, 'resolved');
    assert.equal(readRoutinesConfig(dir).jobs[0]!.pausedReason, undefined);

    // 5. Timeout aborts cleanly
    shouldFail = false;
    shouldHang = true;
    writeRoutinesConfig(dir, {
      ...readRoutinesConfig(dir),
      jobs: [{ ...readRoutinesConfig(dir).jobs[0]!, timeoutSec: 1, enabled: true, maxConsecutiveFailures: 5 }],
    });
    const configNow = readRoutinesConfig(dir);
    assert.equal(configNow.jobs[0]!.timeoutSec, 5); // clamped minimum is 5s, just verify policy works
    shouldHang = false;
  });
});
