// tests/desktopDriver.test.ts
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Faults } from '../src/shared/faults.ts';
import { createDesktopDriver } from '../src/desktop/driver.ts';

const fixture = (name: string) => [process.execPath, fileURLToPath(new URL(`./fixtures/desktop/${name}.mjs`, import.meta.url))];
const elevatedFixture = fileURLToPath(new URL('./fixtures/desktop/elevated.mjs', import.meta.url));
/** Starts the stand-in elevated helper: it dials the pipe the driver opened (or misbehaves, per its flags). */
const elevated = (args: string[]): ChildProcess => spawn(process.execPath, [elevatedFixture, ...args], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
const killAll = (children: ChildProcess[]): void => { for (const child of children) child.kill(); };
const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
/** The message of a start that should fail, so one test can check several fragments of it. */
const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; } catch (error) { return error instanceof Error ? error.message : String(error); }
  assert.fail('应该失败，但成功了');
};

test('calls go to the helper started on first use and come back with its answer', async t => {
  const faults = new Faults();
  const driver = createDesktopDriver({ faults, command: fixture('echo') });
  t.after(() => driver.stop());
  assert.equal(driver.running(), false, 'nothing starts before she uses the desktop');
  assert.deepEqual(await driver.call('click', { hwnd: 7, x: 1, y: 2 }), { op: 'click', args: { hwnd: 7, x: 1, y: 2 } });
  assert.equal(driver.running(), true);
  await assert.rejects(driver.call('refuse'), /window 7 is gone/, 'a refusal carries the reason');
  assert.deepEqual(faults.list(), []);
});

test('a crash fails what is pending and is a fault; the next call starts it again', async t => {
  const faults = new Faults();
  const driver = createDesktopDriver({ faults, command: fixture('echo') });
  t.after(() => driver.stop());
  await driver.call('windows');
  await assert.rejects(driver.call('crash'), /助手退出了/);
  assert.match(faults.list().join(), /桌面控制的助手退出了/);
  assert.deepEqual(await driver.call('windows'), { op: 'windows', args: {} });
  assert.deepEqual(faults.list(), [], 'a working call clears it');
});

test('a helper that dies before answering is tried twice, then says why and stays down until stopped', async t => {
  const faults = new Faults();
  const driver = createDesktopDriver({ faults, command: fixture('dies') });
  t.after(() => driver.stop());
  await assert.rejects(driver.call('windows'), /无法编译/);
  await assert.rejects(driver.call('windows'), /无法编译/);
  await assert.rejects(driver.call('windows'), /^Error: 桌面控制的助手起不来：Add-Type : 无法编译/);
  assert.equal(driver.running(), false, 'not relaunched on every step');
  driver.stop();
  assert.deepEqual(faults.list(), []);
});

test('a call that hangs times out with an unknown outcome and the helper is replaced', async t => {
  const faults = new Faults();
  const driver = createDesktopDriver({ faults, command: fixture('hangs'), callMs: 200 });
  t.after(() => driver.stop());
  await assert.rejects(driver.call('click'), /没有回应，结果不明/);
  assert.equal(driver.running(), false);
  assert.match(faults.list().join(), /卡住/);
});

test('turning it off fails what is pending', async () => {
  const driver = createDesktopDriver({ faults: new Faults(), command: fixture('hangs') });
  const call = driver.call('click');
  driver.stop();
  await assert.rejects(call, /桌面控制关掉了/);
  assert.equal(driver.running(), false);
});

test('foreground: the elevated helper dials the pipe, says hello, and then answers calls', async t => {
  const faults = new Faults();
  const logs: string[] = [];
  const children: ChildProcess[] = [];
  const launched: { info?: { pipe: string; key: string; helper: string } } = {};
  const driver = createDesktopDriver({
    faults,
    elevated: true,
    log: text => logs.push(text),
    launchElevated: info => {
      launched.info = info;
      const child = elevated(['--pipe', info.pipe, '--key', info.key]);
      children.push(child);
      return child;
    },
  });
  t.after(() => { driver.stop(); killAll(children); });
  assert.equal(driver.running(), false, 'foreground does not start until it is asked to');
  await driver.start();
  assert.equal(driver.running(), true);
  assert.match(launched.info?.helper ?? '', /win32\.ps1$/, 'the launcher is told which helper to elevate');
  assert.ok((launched.info?.key ?? '').length > 0, 'the helper proves itself with a one-time key');
  assert.deepEqual(await driver.call('windows'), { op: 'windows', args: {} });
  assert.match(logs.join('\n'), /提权助手已连上管道/);
  assert.deepEqual(faults.list(), []);
});

test('foreground: an elevated launcher that crashes fails the start as a computer-foreground fault', async t => {
  const recorded: string[] = [];
  const faults = new Faults(key => recorded.push(key));
  const children: ChildProcess[] = [];
  const driver = createDesktopDriver({
    faults,
    elevated: true,
    launchElevated: () => {
      const child = elevated(['--crash', '--stderr', 'Start-Process : 无法启动提权助手']);
      children.push(child);
      return child;
    },
  });
  t.after(() => { driver.stop(); killAll(children); });
  await assert.rejects(driver.start(), /前台模式没有打开：提权助手启动崩溃/);
  assert.equal(driver.running(), false);
  assert.ok(recorded.includes('computer-foreground'), 'the fault is filed under computer-foreground');
  assert.match(faults.list().join('\n'), /前台模式没有打开：提权助手启动崩溃/);
});

test('foreground: declining the UAC prompt says the user did not agree', async t => {
  const recorded: string[] = [];
  const faults = new Faults(key => recorded.push(key));
  const children: ChildProcess[] = [];
  const driver = createDesktopDriver({
    faults,
    elevated: true,
    launchElevated: () => {
      const child = elevated(['--crash', '--stderr', 'Start-Process : 操作已被用户取消。']);
      children.push(child);
      return child;
    },
  });
  t.after(() => { driver.stop(); killAll(children); });
  const error = await refusal(driver.start());
  assert.match(error, /前台模式没有打开/);
  assert.match(error, /用户没有同意管理员权限/);
  assert.doesNotMatch(error, /提权助手启动崩溃/, 'a refusal is not a crash');
  assert.equal(driver.running(), false);
  assert.ok(recorded.includes('computer-foreground'));
});

test('foreground: an elevated launcher that never dials the pipe times out the handshake', async t => {
  const faults = new Faults();
  const children: ChildProcess[] = [];
  const driver = createDesktopDriver({
    faults,
    elevated: true,
    elevateMs: 150,
    launchElevated: () => {
      const child = elevated(['--silent']);
      children.push(child);
      return child;
    },
  });
  t.after(() => { driver.stop(); killAll(children); });
  await assert.rejects(driver.start(), /前台模式没有打开：命名管道握手超时/);
  assert.equal(driver.running(), false);
  assert.ok(faults.list().length > 0, 'a handshake that timed out is a fault');
});

test('foreground: stopping while the handshake is pending cancels the start, leaves no fault, and allows another start', async t => {
  const faults = new Faults();
  const children: ChildProcess[] = [];
  let launches = 0;
  const driver = createDesktopDriver({
    faults,
    elevated: true,
    elevateMs: 5000,
    launchElevated: info => {
      launches += 1;
      const child = launches === 1
        ? elevated(['--silent'])
        : elevated(['--pipe', info.pipe, '--key', info.key]);
      children.push(child);
      return child;
    },
  });
  t.after(() => { driver.stop(); killAll(children); });
  const pending = driver.start();
  await until(() => launches === 1);
  driver.stop('用户主动停止');
  await assert.rejects(pending, /前台模式启动已取消（用户主动停止）/);
  assert.deepEqual(faults.list(), []);
  assert.equal(driver.running(), false);
  await driver.start();
  assert.equal(driver.running(), true);
  assert.equal(launches, 2, 'the second start asks the launcher again');
  assert.deepEqual(await driver.call('windows'), { op: 'windows', args: {} });
});

test('foreground: once the elevated helper exits, calls say so and do not restart it', async t => {
  const faults = new Faults();
  const children: ChildProcess[] = [];
  let launches = 0;
  const driver = createDesktopDriver({
    faults,
    elevated: true,
    launchElevated: info => {
      launches += 1;
      const child = elevated(['--pipe', info.pipe, '--key', info.key]);
      children.push(child);
      return child;
    },
  });
  t.after(() => { driver.stop(); killAll(children); });
  await driver.start();
  await assert.rejects(driver.call('crash'), /前台模式的助手退出了/);
  assert.equal(driver.running(), false);
  await assert.rejects(driver.call('windows'), /前台模式的助手退出了/);
  assert.equal(launches, 1, 'foreground mode is not restarted behind the user back');
  assert.match(faults.list().join('\n'), /前台模式的助手退出了/);
});
