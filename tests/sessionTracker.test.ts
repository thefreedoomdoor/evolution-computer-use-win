import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, uptime as osUptime } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BOOT_TIME_TOLERANCE_MS,
  createSessionTracker,
  type SessionTrackerDeps,
  type TrackedSessionEntry,
} from '../src/desktop/sessionTracker.ts';

const TEST_NOW = 1_700_000_000_000;
const TEST_UPTIME = 3600;
const TEST_BOOT = TEST_NOW - TEST_UPTIME * 1000;
const TOL = BOOT_TIME_TOLERANCE_MS;

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-session-tracker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tempFile(t: TestContext): string {
  return join(tempDir(t), 'nested', 'owned-child-sessions.json');
}

function fixedDeps(overrides: Partial<SessionTrackerDeps> = {}): SessionTrackerDeps {
  return { now: () => TEST_NOW, uptime: () => TEST_UPTIME, ...overrides };
}

function writeEntries(file: string, entries: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(entries), 'utf8');
}

function readEntries(file: string): TrackedSessionEntry[] {
  return JSON.parse(readFileSync(file, 'utf8')) as TrackedSessionEntry[];
}

function errorOf(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  assert.fail('预期抛出错误，但没有抛');
}

test('recordSession：首次记录写入当前开机基准并创建目录', (t) => {
  const file = tempFile(t);
  const tracker = createSessionTracker(file, fixedDeps());
  tracker.recordSession(7);
  assert.deepEqual(readEntries(file), [{ sessionId: 7, bootTimeUtc: TEST_BOOT }]);
});

test('recordSession：合并已有记录并按 sessionId 去重', (t) => {
  const file = tempFile(t);
  writeEntries(file, [
    { sessionId: 1, bootTimeUtc: TEST_BOOT },
    { sessionId: 2, bootTimeUtc: TEST_BOOT },
  ]);
  const tracker = createSessionTracker(file, fixedDeps());
  tracker.recordSession(1);
  tracker.recordSession(2);
  assert.deepEqual(readEntries(file), [
    { sessionId: 1, bootTimeUtc: TEST_BOOT },
    { sessionId: 2, bootTimeUtc: TEST_BOOT },
  ]);
  assert.equal(readEntries(file).length, 2);
});

test('recordSession：sessionId=0 是空操作', (t) => {
  const file = tempFile(t);
  const tracker = createSessionTracker(file, fixedDeps());
  tracker.recordSession(0);
  assert.equal(existsSync(file), false);
  writeEntries(file, [{ sessionId: 3, bootTimeUtc: TEST_BOOT }]);
  const before = readFileSync(file, 'utf8');
  tracker.recordSession(0);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('recordSession：跨重启旧记录在重新记录时被丢掉', (t) => {
  const file = tempFile(t);
  writeEntries(file, [{ sessionId: 3, bootTimeUtc: TEST_BOOT - 24 * 60 * 60 * 1000 }]);
  const tracker = createSessionTracker(file, fixedDeps());
  tracker.recordSession(5);
  assert.deepEqual(readEntries(file), [{ sessionId: 5, bootTimeUtc: TEST_BOOT }]);
});

test('recordSession：默认 deps 用 Date.now() - os.uptime() * 1000 算开机基准', (t) => {
  const file = tempFile(t);
  const before = Date.now() - osUptime() * 1000;
  createSessionTracker(file).recordSession(9);
  const after = Date.now() - osUptime() * 1000;
  const got = readEntries(file)[0]!.bootTimeUtc;
  assert.ok(got >= before - 1000 && got <= after + 1000, `bootTimeUtc=${got} 不在 [${before}, ${after}] ±1000 内`);
});

test('recordSession：非法 sessionId 精确拒绝', (t) => {
  const file = tempFile(t);
  const tracker = createSessionTracker(file, fixedDeps());
  for (const value of [-1, 1.5, 0x100000000]) {
    const error = errorOf(() => tracker.recordSession(value));
    assert.equal(error.message, `sessionId 必须是 1–4294967295 之间的整数：${value}`);
    assert.ok(error instanceof RangeError);
  }
  assert.equal(existsSync(file), false);
});

test('clearSession：只删指定 id 并保留其它有效记录', (t) => {
  const file = tempFile(t);
  writeEntries(file, [
    { sessionId: 1, bootTimeUtc: TEST_BOOT },
    { sessionId: 2, bootTimeUtc: TEST_BOOT },
  ]);
  createSessionTracker(file, fixedDeps()).clearSession(1);
  assert.deepEqual(readEntries(file), [{ sessionId: 2, bootTimeUtc: TEST_BOOT }]);
});

test('clearSession：没有命中时一个字节都不改', (t) => {
  const file = tempFile(t);
  writeEntries(file, [{ sessionId: 1, bootTimeUtc: TEST_BOOT }]);
  const before = readFileSync(file, 'utf8');
  createSessionTracker(file, fixedDeps()).clearSession(9);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('clearSession：删掉最后一条后删除整个文件', (t) => {
  const file = tempFile(t);
  writeEntries(file, [{ sessionId: 1, bootTimeUtc: TEST_BOOT }]);
  createSessionTracker(file, fixedDeps()).clearSession(1);
  assert.equal(existsSync(file), false);
});

test('clearSession：旧开机的记录不参与，原样留盘', (t) => {
  const file = tempFile(t);
  writeEntries(file, [{ sessionId: 5, bootTimeUtc: TEST_BOOT - 24 * 60 * 60 * 1000 }]);
  const before = readFileSync(file, 'utf8');
  createSessionTracker(file, fixedDeps()).clearSession(5);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('clearSession：非法 sessionId 精确拒绝', (t) => {
  const tracker = createSessionTracker(tempFile(t), fixedDeps());
  const error = errorOf(() => tracker.clearSession(-1));
  assert.equal(error.message, 'sessionId 必须是 1–4294967295 之间的整数：-1');
  assert.ok(error instanceof RangeError);
});

test('cleanupOrphanedSessions：清理枚举到的孤儿会话并返回清理名单', (t) => {
  const file = tempFile(t);
  writeEntries(file, [
    { sessionId: 101, bootTimeUtc: TEST_BOOT },
    { sessionId: 102, bootTimeUtc: TEST_BOOT },
  ]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => [101, 102],
    (id) => { calls.push(id); return true; },
  );
  assert.deepEqual(cleaned, [101, 102]);
  assert.deepEqual(calls, [101, 102]);
  assert.equal(existsSync(file), false);
});

test('cleanupOrphanedSessions：activeId 的会话保留且绝不调用 logoff', (t) => {
  const file = tempFile(t);
  writeEntries(file, [
    { sessionId: 5, bootTimeUtc: TEST_BOOT },
    { sessionId: 6, bootTimeUtc: TEST_BOOT },
  ]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => [5, 6],
    (id) => { calls.push(id); return true; },
    5,
  );
  assert.deepEqual(cleaned, [6]);
  assert.deepEqual(calls, [6]);
  assert.deepEqual(readEntries(file), [{ sessionId: 5, bootTimeUtc: TEST_BOOT }]);
});

test('cleanupOrphanedSessions：activeId 不在枚举里也照样保留', (t) => {
  const file = tempFile(t);
  writeEntries(file, [{ sessionId: 5, bootTimeUtc: TEST_BOOT }]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => [],
    (id) => { calls.push(id); return true; },
    5,
  );
  assert.deepEqual(cleaned, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(readEntries(file), [{ sessionId: 5, bootTimeUtc: TEST_BOOT }]);
});

test('cleanupOrphanedSessions：非本人/控制台/当前进程会话绝不注销', (t) => {
  const file = tempFile(t);
  writeEntries(file, [
    { sessionId: 21, bootTimeUtc: TEST_BOOT },
    { sessionId: 22, bootTimeUtc: TEST_BOOT },
    { sessionId: 23, bootTimeUtc: TEST_BOOT },
    { sessionId: 24, bootTimeUtc: TEST_BOOT },
  ]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => [
      { sessionId: 21, isCurrentUser: false },
      { sessionId: 22, isConsole: true },
      { sessionId: 23, isCurrentProcess: true },
      24,
    ],
    (id) => { calls.push(id); return true; },
  );
  assert.deepEqual(cleaned, [24]);
  assert.deepEqual(calls, [24]);
});

test('cleanupOrphanedSessions：logoff 返回 false 的记录留到下次重试', (t) => {
  const file = tempFile(t);
  writeEntries(file, [{ sessionId: 31, bootTimeUtc: TEST_BOOT }]);
  const tracker = createSessionTracker(file, fixedDeps());
  let allow = false;
  const calls: number[] = [];
  const attempt = (): number[] => tracker.cleanupOrphanedSessions(
    () => [31],
    (id) => { calls.push(id); return allow; },
  );
  assert.deepEqual(attempt(), []);
  assert.deepEqual(readEntries(file), [{ sessionId: 31, bootTimeUtc: TEST_BOOT }]);
  allow = true;
  assert.deepEqual(attempt(), [31]);
  assert.deepEqual(calls, [31, 31]);
  assert.equal(existsSync(file), false);
});

test('cleanupOrphanedSessions：logoff 抛错当做失败并保留记录', (t) => {
  const file = tempFile(t);
  writeEntries(file, [{ sessionId: 32, bootTimeUtc: TEST_BOOT }]);
  const tracker = createSessionTracker(file, fixedDeps());
  assert.doesNotThrow(() => {
    assert.deepEqual(tracker.cleanupOrphanedSessions(() => [32], () => { throw new Error('拒绝访问'); }), []);
  });
  assert.deepEqual(readEntries(file), [{ sessionId: 32, bootTimeUtc: TEST_BOOT }]);
  assert.deepEqual(tracker.cleanupOrphanedSessions(() => [32], () => true), [32]);
});

test('cleanupOrphanedSessions：不在枚举里的记录保留且不调 logoff', (t) => {
  const file = tempFile(t);
  writeEntries(file, [
    { sessionId: 41, bootTimeUtc: TEST_BOOT },
    { sessionId: 42, bootTimeUtc: TEST_BOOT },
  ]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => [42],
    (id) => { calls.push(id); return true; },
  );
  assert.deepEqual(cleaned, [42]);
  assert.deepEqual(calls, [42]);
  assert.deepEqual(readEntries(file), [{ sessionId: 41, bootTimeUtc: TEST_BOOT }]);
});

test('cleanupOrphanedSessions：枚举瞬时失败时保留所有记录', (t) => {
  const file = tempFile(t);
  writeEntries(file, [{ sessionId: 43, bootTimeUtc: TEST_BOOT }]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => { throw new Error('WTS 枚举失败'); },
    (id) => { calls.push(id); return true; },
  );
  assert.deepEqual(cleaned, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(readEntries(file), [{ sessionId: 43, bootTimeUtc: TEST_BOOT }]);
});

test('cleanupOrphanedSessions：没有记录时不枚举、直接删空文件', (t) => {
  const file = tempFile(t);
  const tracker = createSessionTracker(file, fixedDeps());
  let called = 0;
  const result = tracker.cleanupOrphanedSessions(() => { called += 1; return [1]; }, () => true);
  assert.deepEqual(result, []);
  assert.equal(called, 0);
  writeEntries(file, []);
  assert.deepEqual(tracker.cleanupOrphanedSessions(() => { called += 1; return [1]; }, () => true), []);
  assert.equal(called, 0);
  assert.equal(existsSync(file), false);
});

test('cleanupOrphanedSessions：开机容差边界 ±5 分钟含两端，超过 1 毫秒丢弃', (t) => {
  const file = tempFile(t);
  writeEntries(file, [
    { sessionId: 1, bootTimeUtc: TEST_BOOT + TOL },
    { sessionId: 2, bootTimeUtc: TEST_BOOT - TOL },
    { sessionId: 3, bootTimeUtc: TEST_BOOT + TOL + 1 },
    { sessionId: 4, bootTimeUtc: TEST_BOOT - TOL - 1 },
  ]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => [1, 2, 3, 4],
    (id) => { calls.push(id); return true; },
  );
  assert.deepEqual(cleaned, [1, 2]);
  assert.deepEqual(calls, [1, 2]);
});

test('cleanupOrphanedSessions：坏 JSON 不抛错，当空表并删文件', (t) => {
  const file = tempFile(t);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{not-json', 'utf8');
  let called = 0;
  assert.deepEqual(
    createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(() => { called += 1; return [1]; }, () => true),
    [],
  );
  assert.equal(called, 0);
  assert.equal(existsSync(file), false);
});

test('cleanupOrphanedSessions：结构坏的条目逐条忽略，好条目照常清理', (t) => {
  const file = tempFile(t);
  writeEntries(file, [
    null,
    7,
    { sessionId: '1', bootTimeUtc: TEST_BOOT },
    { sessionId: 1, bootTimeUtc: 'not-a-date' },
    { sessionId: 1, bootTimeUtc: TEST_BOOT },
  ]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => [1],
    (id) => { calls.push(id); return true; },
  );
  assert.deepEqual(cleaned, [1]);
  assert.deepEqual(calls, [1]);
});

test('cleanupOrphanedSessions：重复的 sessionId 只注销一次', (t) => {
  const file = tempFile(t);
  writeEntries(file, [
    { sessionId: 51, bootTimeUtc: TEST_BOOT },
    { sessionId: 51, bootTimeUtc: TEST_BOOT },
  ]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => [51],
    (id) => { calls.push(id); return true; },
  );
  assert.deepEqual(cleaned, [51]);
  assert.deepEqual(calls, [51]);
});

test('cleanupOrphanedSessions：跨重启旧 ID 不误杀', (t) => {
  const file = tempFile(t);
  writeEntries(file, [{ sessionId: 61, bootTimeUtc: TEST_BOOT - 24 * 60 * 60 * 1000 }]);
  const calls: number[] = [];
  const cleaned = createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(
    () => [61],
    (id) => { calls.push(id); return true; },
  );
  assert.deepEqual(cleaned, []);
  assert.deepEqual(calls, []);
  assert.equal(existsSync(file), false);
});

test('cleanupOrphanedSessions：参数不是函数时精确报错', (t) => {
  const tracker = createSessionTracker(tempFile(t), fixedDeps());
  const noEnum = errorOf(() => tracker.cleanupOrphanedSessions(null as never, () => true));
  assert.equal(noEnum.message, 'enumerateOther 必须是函数');
  assert.ok(noEnum instanceof TypeError);
  const noLogoff = errorOf(() => tracker.cleanupOrphanedSessions(() => [], null as never));
  assert.equal(noLogoff.message, 'logoff 必须是函数');
  assert.ok(noLogoff instanceof TypeError);
});

test('cleanupOrphanedSessions：非法 activeId 精确报错', (t) => {
  const tracker = createSessionTracker(tempFile(t), fixedDeps());
  const error = errorOf(() => tracker.cleanupOrphanedSessions(() => [], () => true, -3));
  assert.equal(error.message, 'activeId 必须是 1–4294967295 之间的整数：-3');
  assert.ok(error instanceof RangeError);
});

test('cleanupOrphanedSessions：非数组 JSON 与空文件容错', (t) => {
  const file = tempFile(t);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{"sessionId": 1}', 'utf8');
  assert.deepEqual(createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(() => [1], () => true), []);
  writeFileSync(file, '', 'utf8');
  assert.deepEqual(createSessionTracker(file, fixedDeps()).cleanupOrphanedSessions(() => [1], () => true), []);
});

test('recordSession：坏 JSON 文件被当作空表并重写', (t) => {
  const file = tempFile(t);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{not-json', 'utf8');
  createSessionTracker(file, fixedDeps()).recordSession(8);
  assert.deepEqual(readEntries(file), [{ sessionId: 8, bootTimeUtc: TEST_BOOT }]);
});

test('recordSession：文件写不进去也不抛错（best effort）', (t) => {
  const dir = tempDir(t);
  const tracker = createSessionTracker(dir, fixedDeps());
  assert.doesNotThrow(() => tracker.recordSession(7));
});

test('recordSession：先写同目录临时文件再原子替换，不留下临时文件', (t) => {
  const file = tempFile(t);
  const tracker = createSessionTracker(file, fixedDeps());
  tracker.recordSession(44);
  assert.deepEqual(readEntries(file), [{ sessionId: 44, bootTimeUtc: TEST_BOOT }]);
  assert.deepEqual(readdirSync(join(file, '..')).filter((name) => name.endsWith('.tmp')), []);
});

test('完整流程：recordSession → cleanupOrphanedSessions → 文件清空', (t) => {
  const file = tempFile(t);
  const tracker = createSessionTracker(file, fixedDeps());
  tracker.recordSession(71);
  tracker.recordSession(72);
  const seen: number[] = [];
  const cleaned = tracker.cleanupOrphanedSessions(() => [71, 72], (id) => { seen.push(id); return true; });
  assert.deepEqual(cleaned, [71, 72]);
  assert.deepEqual(seen, [71, 72]);
  assert.equal(existsSync(file), false);
});
