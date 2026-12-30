import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Faults } from '../src/shared/faults.ts';
import { createComputerUse, type ComputerUseOptions } from '../src/index.ts';
import { decodeMessageLine } from '../src/procedures/messages.ts';
import { forgetPolicies } from '../src/policies.ts';
import type { Page } from '../src/browser/page.ts';

const browser = () => ({ run: async () => '', scratch: async () => '', show: async () => {}, status: () => ({ state: 'stopped' as const, binary: 'msedge.exe' }), stop() {} });
function setup(t: test.TestContext, options: Partial<ComputerUseOptions> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'computer-module-')); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const computer = createComputerUse({ dataDir, browser: browser() as never, ...options });
  t.after(() => computer.stop());
  return { dataDir, computer };
}
const names = (computer: ReturnType<typeof createComputerUse>) => computer.tools().map(tool => tool.name);

test('the plugin offers its tools, keeps its tool list as the agent learns, and reports its state', async t => {
  const { dataDir, computer } = setup(t);
  const before = computer.tools();
  assert.ok(names(computer).includes('computer_use'));
  assert.equal(await computer.routines(), undefined);
  await computer.call('procedure_save', { json: JSON.stringify({ name: '看看', category: 'web', description: '看看', params: {}, steps: [{ open: 'https://example.com/' }] }) });
  assert.equal(computer.tools(), before, 'learning something new does not change the tool list');
  assert.deepEqual(computer.status(), {
    browser: { state: 'stopped', binary: 'msedge.exe' }, dir: join(dataDir, 'procedures'),
    categories: [{ name: 'web', guide: false, operations: [{ name: '看看', description: '看看', onAlarm: false, last: null }] }],
    desktop: null, inbox: null, faults: [],
  });
  await assert.rejects(computer.call('nothing', {}), /没有 nothing 这个工具/);
  await assert.rejects(computer.call('desktop', { action: 'shot' }), /桌面控制没有打开/);
});

test('procedures and the browser profile can live elsewhere, so agents share what they learned', async t => {
  const shared = mkdtempSync(join(tmpdir(), 'computer-shared-')); t.after(() => rmSync(shared, { recursive: true, force: true }));
  const one = setup(t, { proceduresDir: shared }).computer, two = setup(t, { proceduresDir: shared }).computer;
  await one.call('procedure_save', { json: JSON.stringify({ name: '看看', category: 'web', description: '看看', params: {}, steps: [{ open: 'https://example.com/' }] }) });
  assert.match((await two.call('computer_use', { target: 'web' })).text, /操作：看看/);
});

test('what a procedure reads is filed once in messages.jsonl, unless filing is off', async t => {
  const page = { open: async () => {}, extract: async () => [{ id: 'm1', text: '你好' }], brief: async () => '' } as unknown as Page;
  const reading = { ...browser(), run: <T>(work: (p: Page, signal: AbortSignal) => Promise<T>) => work(page, new AbortController().signal) };
  const json = JSON.stringify({ name: '读', category: 'web', description: '读', params: {}, steps: [{ open: 'https://example.com/' }, { extract: { list: { css: '.m' }, fields: { id: { attr: 'data-id' }, text: { css: '.t' } } } }],
    messages: { channel: 'web', accountId: 'me', conversationType: 'private', conversationId: 'c', messageId: '{{id}}', speakerId: 'u', content: '{{text}}' } });
  const { dataDir, computer } = setup(t, { browser: reading as never });
  await computer.call('procedure_save', { json });
  assert.match((await computer.call('procedure_run', { path: 'web/读' })).text, /新记进消息记录 1 条/);
  assert.match((await computer.call('procedure_run', { path: 'web/读' })).text, /新记进消息记录 0 条/, 'reading it again files nothing new');
  const raw = readFileSync(join(dataDir, 'messages.jsonl'), 'utf8');
  const lines = raw.trim().split('\n');
  assert.deepEqual(lines.map(line => decodeMessageLine(line)?.content), ['你好']);
  assert.doesNotMatch(raw, /你好/, '消息内容加密落盘，不明文');
  const off = setup(t, { browser: reading as never, messages: false }).computer;
  await off.call('procedure_save', { json });
  assert.equal((await off.call('procedure_run', { path: 'web/读' })).text, '{"rows":[{"id":"m1","text":"你好"}]}');
});

test('stopping clears the browser fault and the faults of broken procedure files', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'computer-module-')); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(join(dataDir, 'procedures'));
  writeFileSync(join(dataDir, 'procedures', 'broken.json'), '{not json');
  const faults = new Faults();
  const computer = createComputerUse({ dataDir, faults, browser: browser() as never });
  computer.status();
  faults.set('computer', '专用浏览器没能打开：x');
  assert.ok(faults.list().some(line => line.includes('broken.json')));
  assert.match((await computer.call('computer_use', {})).text, /现在有问题的：[\s\S]*broken\.json/);
  computer.stop();
  assert.deepEqual(faults.list(), []);
});

test('a corrupt policy file surfaces as an app-policies fault once and clears when fixed', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'computer-module-policies-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const policyFile = join(dataDir, 'app-policies.json');
  writeFileSync(policyFile, '{broken');
  const saved = process.env.EVOCU_POLICIES_FILE;
  process.env.EVOCU_POLICIES_FILE = policyFile;
  forgetPolicies();
  t.after(() => {
    if (saved === undefined) delete process.env.EVOCU_POLICIES_FILE; else process.env.EVOCU_POLICIES_FILE = saved;
    forgetPolicies();
  });
  const notices: Array<{ key: string; text: string | undefined }> = [];
  const faults = new Faults((key, text) => { notices.push({ key, text }); });
  const driver = { call: async (op: string) => op === 'windows' ? { windows: [] } : {}, running: () => true, stop() {} };
  const computer = createComputerUse({ dataDir, faults, browser: browser() as never, platform: 'win32', inbox: false, desktopDriver: () => driver });
  t.after(() => computer.stop());
  computer.setDesktop(true);
  await computer.call('desktop', { action: 'open' });
  assert.equal(faults.list().filter(line => line.includes('应用策略文件读取失败')).length, 1);
  const policyNotices = () => notices.filter(entry => entry.key === 'app-policies');
  assert.equal(policyNotices().length, 1, 'the fault is announced once');
  await computer.call('desktop', { action: 'open' });
  assert.equal(policyNotices().length, 1, 'repeating the same broken file does not spam the fault channel');
  writeFileSync(policyFile, JSON.stringify({ apps: [{ match: 'app:notepad', label: '记事本', mode: 'background' }] }));
  const later = new Date(Date.now() + 1000);
  utimesSync(policyFile, later, later);
  await computer.call('desktop', { action: 'open' });
  assert.equal(faults.list().filter(line => line.includes('应用策略文件读取失败')).length, 0, 'fixing the file clears the fault');
  assert.deepEqual(policyNotices().map(entry => entry.text === undefined), [false, true], 'clearing is announced once');
});

test('the desktop switch adds and removes the desktop tool and tells the host; on another system it is a fault, not a tool', async t => {
  let stopped = 0, changed = 0;
  const driver = { call: async () => ({}), running: () => false, stop: () => { stopped++; } };
  const faults = new Faults();
  const { computer } = setup(t, { faults, platform: 'win32', desktopDriver: () => driver, inbox: false, onToolsChanged: () => { changed++; } });
  assert.equal(names(computer).includes('desktop'), false, 'off by default');
  assert.equal(computer.setDesktop(true), undefined);
  assert.equal(changed, 1);
  assert.equal(names(computer).filter(name => name === 'desktop').length, 1);
  assert.deepEqual(computer.status().desktop, { running: false, mode: 'background', foreground: false, halted: false, recent: [] });
  computer.setDesktop(true);
  assert.equal(changed, 1, 'turning on what is on changes nothing');
  computer.setDesktop(false);
  assert.deepEqual([stopped, changed], [1, 2]);
  assert.equal(computer.status().desktop, null);
  const elsewhere = setup(t, { faults, platform: 'linux' }).computer;
  assert.equal(elsewhere.setDesktop(true), '桌面控制目前只支持 Windows');
  assert.equal(names(elsewhere).includes('desktop'), false);
  assert.deepEqual(faults.list(), ['桌面控制目前只支持 Windows']);
  elsewhere.stop();
  assert.deepEqual(faults.list(), []);
});

test('the inbox goes on and off with desktop control, with a helper of its own; what it gathers waits for the agent', async t => {
  const calls: string[] = [];
  let helpers = 0, stopped = 0, flashes = [{ app: '钉钉', exe: 'DingTalk', at: new Date().toISOString() }];
  const helper = { call: async (op: string) => { calls.push(op); if (op === 'flashes') { const out = { flashes }; flashes = []; return out; } return { notifications: [] }; }, running: () => false, stop: () => { stopped++; } };
  const { computer } = setup(t, { platform: 'win32', desktopDriver: () => ({ call: async () => ({}), running: () => false, stop() {} }),
    inbox: { timeZone: 'Asia/Shanghai', pollMs: 10 }, inboxHelper: () => { helpers++; return helper; } });
  assert.equal(computer.status().inbox, null, 'desktop control is off: nothing is watched');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual([helpers, calls.length], [0, 0]);
  computer.setDesktop(true);
  assert.ok(names(computer).includes('inbox_read'));
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual([calls.includes('notifications'), calls.includes('flashes')], [true, true]);
  computer.setDesktop(false);
  assert.deepEqual([computer.status().inbox, stopped], [null, 1], 'turning desktop control off stops the inbox and its helper');
  assert.equal(names(computer).includes('inbox_read'), false);
});

test('inbox words wait in the mailbox: the next result carries a one-line hint, inbox_read the words', async t => {
  const helper = (posted: unknown[]) => ({ call: async (op: string) => op === 'flashes' ? { flashes: posted.splice(0) } : { notifications: [] }, running: () => false, stop() {} });
  const flashes = [{ app: '钉钉', exe: 'DingTalk', at: new Date().toISOString() }];
  const { computer } = setup(t, { platform: 'win32', desktopDriver: () => ({ call: async () => ({}), running: () => false, stop() {} }),
    inbox: { timeZone: 'Asia/Shanghai', pollMs: 5, quietMs: 20 }, inboxHelper: () => helper(flashes) });
  computer.setDesktop(true);
  for (let tries = 0; tries < 100 && !computer.status().inbox?.unread; tries++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(computer.status().inbox?.unread, 1);
  const first = await computer.call('computer_use', { target: 'x' });
  assert.match(first.text, /（信箱有新动静，手头的事做完了用 inbox_read 看。）$/);
  assert.doesNotMatch(first.text, /钉钉/, 'the words themselves wait until the agent reads them');
  assert.doesNotMatch((await computer.call('computer_use', { target: 'x' })).text, /信箱有新动静/, 'hinted once');
  const read = await computer.call('inbox_read', {});
  assert.match(read.text, /^外面有动静（任务栏上看到的）[\s\S]*- 钉钉：任务栏在闪/);
  assert.equal((await computer.call('inbox_read', {})).text, '信箱里没有新的动静。');
});

test('a stop pressed between steps reaches the agent with its next result; release lets it act again', async t => {
  let events!: (name: string) => void, halts = 0;
  const driver = { call: async (op: string) => op === 'windows' ? { windows: [] } : {}, running: () => true, stop() {} };
  const { computer } = setup(t, { platform: 'win32', inbox: false, desktopDriver: on => { events = on; return driver; }, onHalt: () => { halts++; } });
  computer.setDesktop(true);
  events('stop');
  assert.deepEqual([computer.halted(), halts], [true, 1]);
  const next = await computer.call('computer_use', {});
  assert.match(next.text, /（用户刚才按了停下：在用户解除之前，不能再操作用户的电脑。先问问用户。）$/);
  assert.doesNotMatch((await computer.call('computer_use', {})).text, /按了停下/, 'said once');
  await assert.rejects(computer.call('desktop', { action: 'open' }), /用户按了停下/);
  computer.release();
  assert.equal(computer.halted(), false);
  assert.match((await computer.call('desktop', { action: 'open' })).text, /开着的窗口/);
});


test('audit files follow dataDir so --data export and distill read the same directory', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'computer-module-audit-')); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const previousAppearance = process.env.EVOCU_APPEARANCE_FILE;
  const previousActivity = process.env.EVOCU_ACTIVITY_FILE;
  process.env.EVOCU_APPEARANCE_FILE = join(dataDir, 'appearance.json');
  process.env.EVOCU_ACTIVITY_FILE = join(dataDir, 'activity.json');
  t.after(() => {
    if (previousAppearance === undefined) delete process.env.EVOCU_APPEARANCE_FILE; else process.env.EVOCU_APPEARANCE_FILE = previousAppearance;
    if (previousActivity === undefined) delete process.env.EVOCU_ACTIVITY_FILE; else process.env.EVOCU_ACTIVITY_FILE = previousActivity;
  });
  const computer = createComputerUse({ dataDir, browser: browser() as never, inbox: false });
  t.after(() => computer.stop());
  await computer.call('procedure_save', { json: JSON.stringify({ name: '审计目录', category: 'web', description: '审计目录', params: {}, steps: [{ open: 'https://example.com/' }] }) });
  const files = readdirSync(join(dataDir, 'audit'));
  assert.ok(files.some(name => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)), 'audit JSONL lands under <dataDir>/audit');
});
