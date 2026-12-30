import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { browserCandidates, findBrowser, launchArgs, launchBrowser, runningPort } from '../src/browser/edge.ts';

test('Edge is looked for before Chrome, machine-wide before per-user', () => {
  const list = browserCandidates({ 'PROGRAMFILES(X86)': 'X86', PROGRAMFILES: 'PF', LOCALAPPDATA: 'LA' });
  assert.equal(list.length, 6);
  assert.match(list[0]!, /X86.*Microsoft.*Edge.*msedge\.exe$/);
  assert.match(list[2]!, /LA.*msedge\.exe$/);
  assert.match(list[3]!, /X86.*Google.*chrome\.exe$/);
  assert.equal(findBrowser(list, path => path === list[4]), list[4]);
  assert.equal(findBrowser(list, () => false), undefined);
});

test('her browser runs on its own profile, with no origin allowed to the debugging port', () => {
  const args = launchArgs('D:/w/browser');
  assert.ok(args.includes('--user-data-dir=D:/w/browser'));
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.ok(!args.some(arg => arg.startsWith('--remote-allow-origins')));
  assert.ok(args.includes('--headless=new'), 'the system fallback follows the same headless-by-default policy');
  assert.ok(args.includes('--disable-extensions'), 'an extension synced in from the partner opens its own windows and edits her pages');
  assert.ok(args.includes('--disable-sync'), 'the partner\'s bookmarks, autofill and extensions stay out of her browser');
});

test('a port file is trusted only while the browser answers on it; a stale one is removed, a fresh one kept', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'computer-edge-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(await runningPort(dir), 0);
  const file = join(dir, 'DevToolsActivePort');
  writeFileSync(file, '9333\n/devtools/browser/x');
  const answering = (async () => new Response('{}')) as typeof fetch;
  assert.equal(await runningPort(dir, answering), 9333);
  const silent = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
  // 刚写的文件可能只是浏览器还没起来：留着，别删（删了会把正在启动的浏览器当死掉）。
  assert.equal(await runningPort(dir, silent), 0);
  assert.equal(existsSync(file), true, 'fresh port file is left alone');
  // 过了很久仍没人应答，才是真的死了：删掉。
  const old = new Date(Date.now() - 3600_000);
  utimesSync(file, old, old);
  assert.equal(await runningPort(dir, silent), 0);
  assert.equal(existsSync(file), false, 'stale port file is removed');
});

test('a browser that cannot be started is reported, not waited for', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'computer-edge-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(launchBrowser(join(dir, 'missing.exe'), dir, 2000), /浏览器没能启动/);
});

// --- headless toggle (Go-1) ---

test('system fallback is headless like the bundled runtime; EVOCU_BROWSER_HEADLESS=0 asks for a window', () => {
  const saved = process.env.EVOCU_BROWSER_HEADLESS;
  delete process.env.EVOCU_BROWSER_HEADLESS;
  try {
    assert.equal(launchArgs('D:/w').includes('--headless=new'), true, 'headless by default, same as readBrowserPolicy');
    assert.equal(launchArgs('D:/w', { headless: false }).includes('--headless=new'), false, 'explicit false asks for a visible window');
    process.env.EVOCU_BROWSER_HEADLESS = '0';
    assert.equal(launchArgs('D:/w').includes('--headless=new'), false, 'EVOCU_BROWSER_HEADLESS=0 shows the window');
    assert.equal(launchArgs('D:/w', { headless: true }).includes('--headless=new'), true, 'an explicit true wins over the env');
  } finally {
    if (saved === undefined) delete process.env.EVOCU_BROWSER_HEADLESS; else process.env.EVOCU_BROWSER_HEADLESS = saved;
  }
});

test('system fallback arguments carry the proxy and certificate switches', () => {
  const args = launchArgs('D:/w', { headless: true, proxy: 'http://127.0.0.1:8080', ignoreCertificateErrors: true });
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:8080'));
  assert.ok(args.includes('--proxy-bypass-list=127.0.0.1;localhost;::1'));
  assert.ok(args.includes('--ignore-certificate-errors'));
  const plain = launchArgs('D:/w', { headless: true, proxy: null, ignoreCertificateErrors: false });
  assert.equal(plain.some(arg => arg.startsWith('--proxy-server=')), false);
  assert.equal(plain.includes('--ignore-certificate-errors'), false);
});

test('headless keeps the isolated profile and the debugging port it needs', () => {
  const args = launchArgs('D:/w/browser', { headless: true });
  assert.ok(args.includes('--user-data-dir=D:/w/browser'));
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.ok(args.includes('--disable-extensions'));
  assert.equal(args[args.length - 1], 'about:blank');
});
