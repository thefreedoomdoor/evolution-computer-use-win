import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAudit, detailOf, type AuditEntry } from '../src/audit.ts';
import { DEFAULT_APPEARANCE, forgetAppearance, type AuditLogAppearance } from '../src/appearance.ts';
import { readTraceFile } from '../src/trace/archive.ts';
import { auditRecordToLine, encodeTrace, type AuditRecord } from '../src/trace/codec.ts';

const made: string[] = [];
function temp(name: string): string { const dir = mkdtempSync(join(tmpdir(), name)); made.push(dir); return dir; }
test.after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  delete process.env.EVOCU_AUDIT_DIR;
  delete process.env.EVOCU_ACTIVITY_FILE;
  delete process.env.EVOCU_APPEARANCE_FILE;
  forgetAppearance();
});

/** 一个和真实 ~/.evolution-computer-use 隔开的审计环境：临时 dataDir（home）、它下面的 audit/、临时 appearance.json 与 activity.json。 */
function setup(options: { auditLog?: Partial<AuditLogAppearance>; activity?: unknown } = {}) {
  // 与真实布局一致：审计目录是 <dataDir>/audit，思考强度状态文件在它上一级 <dataDir>/thinking-effort-state.json。
  const home = temp('evocu-audit-home-');
  const root = join(home, 'audit');
  mkdirSync(root, { recursive: true });
  const appearanceFile = join(home, 'appearance.json');
  writeFileSync(appearanceFile, JSON.stringify({ auditLog: { ...DEFAULT_APPEARANCE.auditLog, ...(options.auditLog ?? {}) } }), 'utf8');
  const activityFile = join(home, 'activity.json');
  if (options.activity !== undefined) writeFileSync(activityFile, JSON.stringify(options.activity), 'utf8');
  process.env.EVOCU_AUDIT_DIR = root;
  process.env.EVOCU_ACTIVITY_FILE = activityFile;
  process.env.EVOCU_APPEARANCE_FILE = appearanceFile;
  forgetAppearance();
  return { root, home, appearanceFile, activityFile };
}

const two = (value: number) => String(value).padStart(2, '0');
const dayName = (at: Date) => `audit-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}.jsonl`;
const lines = (file: string) => readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim());
const rows = (file: string) => lines(file).map(line => JSON.parse(line) as Record<string, unknown>);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const NOON = new Date(2026, 10, 24, 13, 2, 11, 482);
const traceSegmentsFor = (root: string, at: Date) => {
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return readdirSync(root).filter(name => name.startsWith(`trace-${day}.`) && (name.endsWith('.trc') || name.endsWith('.trc.gz')))
    .sort((left, right) => Number(left.match(/\.(\d+)\.trc/)?.[1] ?? 0) - Number(right.match(/\.(\d+)\.trc/)?.[1] ?? 0));
};
/** 一天的审计记录：有双写的 JSONL 就以它为准（与用户看到的导出一致），只有旧数据时才读 trace 段（.trc/.trc.gz）。 */
const dayRows = (root: string, at: Date): Record<string, unknown>[] => {
  const legacy = join(root, dayName(at));
  if (existsSync(legacy)) return rows(legacy);
  const out: Record<string, unknown>[] = [];
  for (const name of traceSegmentsFor(root, at)) out.push(...(readTraceFile(join(root, name)) as unknown as Record<string, unknown>[]));
  return out;
};

function entry(patch: Partial<AuditEntry> = {}): AuditEntry {
  return { at: NOON, tool: 'desktop', action: 'click', app: '微信', x: 412, y: 238, ok: true, result: '点了 (412,238)', ...patch };
}

test('one step is one JSON line: every contract field, local time with its offset, empty fields at their defaults', () => {
  const s = setup({ activity: { sessionId: 'abcdef12-3456-7890-abcd-ef1234567890', turn: 4, progress: { reasoning: '先点开设置' } } });
  const audit = createAudit();
  audit.record(entry({ exe: 'Weixin.exe', title: '微信', reason: '点开设置' }));
  const [row] = dayRows(s.root, NOON);
  assert.deepEqual(Object.keys(row), ['at', 'session', 'turn', 'tool', 'action', 'app', 'exe', 'title', 'x', 'y', 'x2', 'y2', 'double', 'right', 'key', 'modifiers', 'text', 'direction', 'seconds', 'ok', 'result', 'reason', 'shot'], 'the contract fields, in contract order');
  assert.match(String(row.at), /^2026-11-24T13:02:11\.482[+-]\d{2}:\d{2}$/, 'local time with an offset, not Z');
  assert.equal(row.session, 'abcdef12-3456-7890-abcd-ef1234567890');
  assert.equal(row.turn, 4, 'the turn from activity.json');
  assert.deepEqual([row.tool, row.action, row.app, row.exe, row.title], ['desktop', 'click', '微信', 'Weixin.exe', '微信']);
  assert.deepEqual([row.x, row.y, row.x2, row.y2], [412, 238, null, null]);
  assert.deepEqual([row.double, row.right], [false, false]);
  assert.deepEqual([row.key, row.text, row.direction, row.seconds, row.shot], ['', '', '', 0, '']);
  assert.deepEqual([row.ok, row.result, row.reason], [true, '点了 (412,238)', '点开设置']);
  assert.deepEqual(row.modifiers, []);
  audit.close();
});

test('the reason: what the agent said, else the last thought in activity.json, flattened and cut at 500 characters', async () => {
  const s = setup({ activity: { sessionId: 's', turn: 2, progress: { reasoning: '先  看一眼\n设置，再点开' } } });
  const audit = createAudit();
  audit.record(entry({ reason: '  agent 自己写的 理由 ' }));
  audit.record(entry());
  const [given, fallback] = dayRows(s.root, NOON);
  assert.equal(given.reason, 'agent 自己写的 理由', 'the agent reason wins, whitespace folded');
  assert.equal(fallback.reason, '先 看一眼 设置，再点开', 'else the last thought from activity.json');

  // 一秒之内不重读 activity.json。
  writeFileSync(s.activityFile, JSON.stringify({ progress: { reasoning: '换了一段想法' } }), 'utf8');
  audit.record(entry());
  assert.equal(dayRows(s.root, NOON).at(-1)!.reason, '先 看一眼 设置，再点开', 'read at most once a second');
  await pause(1050);
  audit.record(entry());
  assert.equal(dayRows(s.root, NOON).at(-1)!.reason, '换了一段想法', 'a second later it is read again');

  writeFileSync(s.activityFile, JSON.stringify({ progress: { reasoning: '长'.repeat(600) } }), 'utf8');
  await pause(1050);
  audit.record(entry());
  assert.equal(String(dayRows(s.root, NOON).at(-1)!.reason).length, 500, 'cut at 500 characters');
  audit.close();
});

test('the audit window reads audit-live.tsv: 40 rows, 12 columns, no tab or newline inside a field, no .tmp left behind', () => {
  const s = setup();
  const audit = createAudit();
  for (let i = 0; i < 45; i += 1) {
    audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, i), action: 'press', key: 'ctrl+s', reason: `第${i}步\t原因\n第二行` }));
  }
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 59), ok: false, result: '没做成：窗口不见了' }));
  const file = join(s.root, 'audit-live.tsv');
  const shown = lines(file);
  assert.equal(shown.length, 40, 'only the latest 40');
  for (const row of shown) {
    assert.equal(row.split('\t').length, 12, 'tab only ever separates columns');
    assert.ok(!/[\r\n]/.test(row));
  }
  const [at, ok, action, app, detail, reason, shot, hwnd, channel, effortMode, effortApplied, effortReason] = shown.at(-2)!.split('\t');
  assert.match(at, /^\d{2}:\d{2}:\d{2}$/, 'HH:mm:ss');
  assert.equal(ok, '1');
  assert.equal(action, 'press');
  assert.equal(app, '微信');
  assert.equal(detail, '按键 Ctrl+S');
  assert.equal(reason, '第44步 原因 第二行', 'tab and newline become a space');
  assert.equal(shot, '');
  assert.equal(hwnd, '', 'no bound window handle: the column is still there, just empty');
  assert.equal(channel, '', 'no channel: the column is still there, just empty');
  assert.equal(effortMode, '', 'no effort state file: the column is still there, just empty');
  assert.equal(effortApplied, '', 'no applied effort without a state file');
  assert.equal(effortReason, '', 'no effort reason without a state file');
  assert.ok(!readdirSync(s.root).some(name => name.includes('.tmp')), 'written aside and renamed, never left half');
  const failed = shown.at(-1)!.split('\t');
  assert.equal(failed[1], '0', 'a step that failed says so');
  assert.equal(failed[2], 'click');
  assert.equal(failed[4], '点击 (412,238)');

  // 下一次启动接上这一屏，不从头开始。
  const again = createAudit();
  again.record(entry({ at: new Date(2026, 10, 24, 13, 3, 0), action: 'open', app: '微信' }));
  const after = lines(file);
  assert.equal(after.length, 40);
  assert.equal(after.at(-1)!.split('\t')[4], '打开 微信', 'a new audit carries on from the rows already there');
  again.close();
  audit.close();
});

test('audit-live carries the bound window handle on the 8th column and the channel on the 9th; an old 7-column row still loads', () => {
  const s = setup();
  const file = join(s.root, 'audit-live.tsv');
  // 上次留下的老文件只有 7 列（没有 hwnd、没有通道、没有思考强度）：读进来补成 12 列，后五列空。
  writeFileSync(file, '13:02:11\t1\tclick\t微信\t点击 (1,2)\t\t\n', 'utf8');
  const audit = createAudit();
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 12), hwnd: 987654 }));
  const shown = lines(file);
  assert.equal(shown.length, 2, 'the old row carries on and the new one is appended');
  assert.equal(shown[0].split('\t').length, 12, 'the old 7-column row is padded to 12');
  assert.equal(shown[0].split('\t')[7], '', 'an old row has no window handle');
  assert.equal(shown[0].split('\t')[8], '', 'an old row has no channel');
  assert.deepEqual(shown[0].split('\t').slice(9), ['', '', ''], 'an old row has no effort columns');
  assert.equal(shown.at(-1)!.split('\t')[7], '987654', 'the new row names the window it is bound to');
  assert.equal(shown.at(-1)!.split('\t')[8], '', 'a plain desktop step has no channel');
  assert.deepEqual(shown.at(-1)!.split('\t').slice(9), ['', '', ''], 'a step with no state file has empty effort columns');
  audit.close();
});

test('a session-container step keeps its channel in audit-live, the trace and the exported jsonl', () => {
  const s = setup();
  const audit = createAudit();
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 10), action: 'click', mode: 'session', sessionId: 2 }));
  const columns = lines(join(s.root, 'audit-live.tsv')).at(-1)!.split('\t');
  assert.equal(columns.length, 12);
  assert.equal(columns[8], 'session', 'the channel rides the 9th column');
  const traced = dayRows(s.root, NOON).at(-1)!;
  assert.equal(traced.mode, 'session', 'the trace keeps the channel');
  assert.equal(traced.sessionId, 2, 'and the session number');
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 11), action: 'press', key: 'enter' }));
  const plain = dayRows(s.root, NOON).at(-1)!;
  assert.equal(plain.mode, undefined, 'a plain step has no channel key at all');
  audit.close();
});


/** 宿主插件写的思考强度状态文件：<dataDir>/thinking-effort-state.json（在审计目录的上一级）。 */
const effortStateFile = (s: { home: string }) => join(s.home, 'thinking-effort-state.json');

test('audit-live appends the thinking effort of the step: mode, applied and reason from thinking-effort-state.json', () => {
  const s = setup();
  writeFileSync(effortStateFile(s), JSON.stringify({ mode: 'elevated', applied: 'high', reason: 'outward_action', at: '2026-11-24T13:02:11.482+08:00', mappedFrom: 'xhigh' }), 'utf8');
  const audit = createAudit();
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 11) }));
  const columns = lines(join(s.root, 'audit-live.tsv')).at(-1)!.split('\t');
  assert.equal(columns.length, 12);
  assert.deepEqual(columns.slice(9), ['elevated', 'high', 'outward_action'], 'columns 10-12 carry effort_mode, effort_applied, effort_reason');

  // 下一步宿主改了状态：新行读到新的值（不是缓存）。
  writeFileSync(effortStateFile(s), JSON.stringify({ mode: 'follow-host', applied: null, reason: '', at: '2026-11-24T13:02:12.000+08:00' }), 'utf8');
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 12) }));
  const next = lines(join(s.root, 'audit-live.tsv')).at(-1)!.split('\t');
  assert.equal(next.length, 12);
  assert.deepEqual(next.slice(9), ['follow-host', '', ''], 'a null applied and empty reason are empty cells');
  audit.close();
});

test('when thinking-effort-state.json is missing, broken or empty the three effort columns are empty', () => {
  const s = setup();
  const audit = createAudit();
  const last = () => lines(join(s.root, 'audit-live.tsv')).at(-1)!.split('\t').slice(9);
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 11) }));
  assert.deepEqual(last(), ['', '', ''], 'no state file: empty');

  writeFileSync(effortStateFile(s), '{not json at all', 'utf8');
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 12) }));
  assert.deepEqual(last(), ['', '', ''], 'broken JSON: empty');

  writeFileSync(effortStateFile(s), '  \n', 'utf8');
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 13) }));
  assert.deepEqual(last(), ['', '', ''], 'empty file: empty');

  writeFileSync(effortStateFile(s), '[]', 'utf8');
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 14) }));
  assert.deepEqual(last(), ['', '', ''], 'not an object: empty');

  writeFileSync(effortStateFile(s), JSON.stringify({ mode: 42, applied: 7, reason: null }), 'utf8');
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 15) }));
  assert.deepEqual(last(), ['', '', ''], 'wrong field types: empty');
  audit.close();
});

test('an old 9-column audit-live row still loads: padded to 12 with empty effort columns and its original values kept', () => {
  const s = setup();
  const file = join(s.root, 'audit-live.tsv');
  const old = '13:02:11\t1\tpress\t微信\t按键 Ctrl+S\t第 9 列原因\t\t987654\tsession';
  writeFileSync(file, `${old}\n`, 'utf8');
  writeFileSync(effortStateFile(s), JSON.stringify({ mode: 'fast', applied: 'low', reason: 'simple_open' }), 'utf8');
  const audit = createAudit();
  assert.equal(lines(file)[0], old, 'loading reads the old file without rewriting it');
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 12), action: 'click' }));
  const shown = lines(file);
  assert.equal(shown.length, 2, 'the old row stays in front of the new one');
  assert.equal(shown[0]!.split('\t').length, 12, 'the old 9-column row is padded to 12');
  assert.deepEqual(shown[0]!.split('\t').slice(0, 9), old.split('\t'), 'the old 9 columns keep their values');
  assert.deepEqual(shown[0]!.split('\t').slice(9), ['', '', ''], 'the old row has no effort columns');
  assert.deepEqual(shown[1]!.split('\t').slice(9), ['fast', 'low', 'simple_open'], 'the new row carries the current effort state');
  audit.close();
});

test('a stored 12-column row keeps its own effort columns across a restart', () => {
  const s = setup();
  const file = join(s.root, 'audit-live.tsv');
  writeFileSync(file, '13:02:11\t1\tclick\t微信\t点击 (1,2)\t\t\t\t\tsingle\tlow\tuser_toggle\n', 'utf8');
  writeFileSync(effortStateFile(s), JSON.stringify({ mode: 'elevated', applied: 'high', reason: 'outward_action' }), 'utf8');
  const audit = createAudit();
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 12) }));
  const shown = lines(file);
  assert.equal(shown.length, 2);
  assert.deepEqual(shown[0]!.split('\t').slice(9), ['single', 'low', 'user_toggle'], 'the old row keeps the effort it was written with');
  assert.deepEqual(shown[1]!.split('\t').slice(9), ['elevated', 'high', 'outward_action'], 'the new row reflects the current state');
  audit.close();
});

test('effort fields are cleaned like every other column: tab, newline and empty values stay in their cells', () => {
  const s = setup();
  writeFileSync(effortStateFile(s), JSON.stringify({ mode: 'single', applied: 'low', reason: '第1行\t原因\n第二行' }), 'utf8');
  const audit = createAudit();
  audit.record(entry({ at: new Date(2026, 10, 24, 13, 2, 11) }));
  const line = lines(join(s.root, 'audit-live.tsv')).at(-1)!;
  assert.ok(!/[\r\n]/.test(line), 'no raw newline in the live row');
  const columns = line.split('\t');
  assert.equal(columns.length, 12, 'tab and newline inside effort fields do not add columns');
  assert.deepEqual(columns.slice(9), ['single', 'low', '第1行 原因 第二行'], 'tab and newline become a space');
  audit.close();
});

test('the thinking effort state never enters the 23-field daily JSONL', () => {
  const s = setup();
  writeFileSync(effortStateFile(s), JSON.stringify({ mode: 'elevated', applied: 'high', reason: 'outward_action' }), 'utf8');
  const audit = createAudit();
  audit.record(entry());
  const [row] = dayRows(s.root, NOON);
  assert.equal(Object.keys(row).length, 23, 'the daily JSONL keeps its 23 fields');
  assert.doesNotMatch(JSON.stringify(row), /elevated|outward_action/, 'no effort fields leak into the JSONL');
  audit.close();
});


test('one Chinese phrase per step for the audit window: click, double, right, drag, keys, text, scroll, tools', () => {
  const say = (patch: Partial<AuditEntry>) => detailOf(entry(patch));
  assert.equal(say({ action: 'click' }), '点击 (412,238)');
  assert.equal(say({ action: 'click', double: true }), '双击 (412,238)');
  assert.equal(say({ action: 'click', right: true }), '右键 (412,238)');
  assert.equal(say({ action: 'drag', x: 1, y: 2, x2: 3, y2: 4 }), '拖动 (1,2)→(3,4)');
  assert.equal(say({ action: 'press', key: 'ctrl+s' }), '按键 Ctrl+S');
  assert.equal(say({ action: 'press', key: 'escape' }), '按键 escape');
  assert.equal(say({ action: 'type', text: '你好' }), '输入 2 个字');
  assert.equal(say({ action: 'scroll', direction: 'down' }), '滚动 ↓');
  assert.equal(say({ action: 'scroll', direction: 'left' }), '滚动 ←');
  assert.equal(say({ action: 'open', app: '微信' }), '打开 微信');
  assert.equal(say({ action: 'shot' }), '截图');
  assert.equal(say({ action: 'page_open https://example.com' }), '打开网址 https://example.com');
  assert.equal(say({ action: 'procedure_run 分类/操作' }), '运行操作 分类/操作');
  assert.equal(say({ action: 'inbox_read' }), '看信箱');
});

test('typed text is never persisted: the day file keeps a length marker, the live phrase keeps only the count', () => {
  const s = setup();
  const audit = createAudit();
  const typed = entry({ action: 'type', text: '机密数据', x: undefined, y: undefined, result: '已输入。' });
  audit.record(typed);
  const [row] = dayRows(s.root, NOON);
  assert.equal(row.text, '‹已隐去 4 字›', '落盘的是字数提示，不是键入的字符');
  assert.doesNotMatch(JSON.stringify(row), /机密|数据/, '日文件里搜不到键入的内容');
  assert.equal(detailOf(typed), '输入 4 个字', '审计窗只给字数');
  audit.close();
});

test('page/inbox/clipboard reads are logged as a marker, not their content', () => {
  const s = setup();
  const audit = createAudit();
  audit.record(entry({ tool: 'page_read', action: 'page_read https://x', result: '私信内容 ABC' }));
  audit.record(entry({ tool: 'inbox_read', action: 'inbox_read', result: '微信：你有一条消息' }));
  audit.record(entry({ tool: 'desktop', action: 'clipboard', result: '粘贴板里的密码' }));
  audit.record(entry({ tool: 'desktop', action: 'click', result: '点了 (412,238)' }));
  const rs = dayRows(s.root, NOON);
  const dumped = JSON.stringify(rs);
  assert.doesNotMatch(dumped, /私信内容|你有一条消息|粘贴板里的密码/, '内容不进日文件');
  for (const row of rs.slice(0, 3)) assert.match(String(row.result), /^‹内容已隐去 \d+ 字，不入审计›$/);
  assert.equal(rs[3].result, '点了 (412,238)', '普通动作的结果照旧');
  audit.close();
});

test('page_batch, page_delta and failed page_eval results are concealed too', () => {
  const s = setup();
  const audit = createAudit();
  audit.record(entry({ tool: 'page_batch', action: 'page_batch', result: '第 1 步 click：ok\n示例 · https://x\n[1] button 发送' }));
  audit.record(entry({ tool: 'page_delta', action: 'page_delta', result: '+ [2] button 新按钮\n页面文字' }));
  audit.record(entry({ tool: 'page_eval', action: 'page_eval', ok: false, result: '页面里的私密内容' }));
  const rows = dayRows(s.root, NOON);
  assert.doesNotMatch(JSON.stringify(rows), /示例|发送|新按钮|页面文字|私密内容/);
  for (const row of rows) assert.match(String(row.result), /^‹内容已隐去 \d+ 字，不入审计›$/);
  audit.close();
});

test('a screenshot is kept in shots/ while the policy allows it, and only the words are kept when it does not', () => {
  const s = setup();
  const audit = createAudit();
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  audit.record(entry({ action: 'shot', image: png }));
  const [row] = dayRows(s.root, NOON);
  assert.match(String(row.shot), /^shots\/blobs\/[0-9a-f]{16}\.png$/, 'a content-addressed path relative to the audit folder');
  assert.deepEqual(readFileSync(join(s.root, String(row.shot))), png);
  assert.equal(lines(join(s.root, 'audit-live.tsv')).at(-1)!.split('\t')[6], row.shot, 'the window opens the same file');
  audit.close();

  const off = setup({ auditLog: { screenshots: false } });
  const quiet = createAudit();
  quiet.record(entry({ action: 'shot', image: png }));
  assert.equal(dayRows(off.root, NOON)[0].shot, '', 'no path when screenshots are off');
  assert.ok(!existsSync(join(off.root, 'shots')), 'and no folder either');
  quiet.close();
});

test('retentionDays: day files and their screenshots that are too old are gone when the audit starts', () => {
  const s = setup({ auditLog: { retentionDays: 1 } });
  mkdirSync(join(s.root, 'shots'), { recursive: true });
  const oldDay = join(s.root, 'audit-2020-01-01.jsonl');
  writeFileSync(oldDay, '{}\n', 'utf8');
  const oldShot = join(s.root, 'shots', '20200101-000000-000-1.png');
  writeFileSync(oldShot, 'old', 'utf8');
  const keptShot = join(s.root, 'shots', '20990101-000000-000-9.png');
  writeFileSync(keptShot, 'new', 'utf8');
  const audit = createAudit();
  assert.ok(!existsSync(oldDay), 'the old day file is deleted');
  assert.ok(!existsSync(oldShot), 'and the screenshot of that day');
  assert.ok(existsSync(keptShot), 'a screenshot that is not old stays');
  audit.close();
});

test('maxScreenshotsMB: the oldest screenshots go first once the folder is too big', () => {
  const s = setup({ auditLog: { maxScreenshotsMB: 20 } });
  const dir = join(s.root, 'shots');
  mkdirSync(dir, { recursive: true });
  // 名字里的日期决定新旧：三天前、两天前、一天前。
  const stamped = (back: number) => { const at = new Date(); at.setDate(at.getDate() - back); return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-000000-000-${back}.png`; };
  const names = [stamped(3), stamped(2), stamped(1)];
  for (const name of names) writeFileSync(join(dir, name), Buffer.alloc(11 * 1024 * 1024));
  const audit = createAudit();
  const left = readdirSync(dir).sort();
  assert.deepEqual(left, [names[2]], '20MB holds one 11MB screenshot: the two oldest are gone');
  audit.close();
});

test('maxEntries: a day that grew too long is cut down to its latest rows', () => {
  const s = setup({ auditLog: { maxEntries: 100 } });
  const today = new Date();
  const file = join(s.root, dayName(today));
  const written = Array.from({ length: 130 }, (_, i) => JSON.stringify({ at: `x-${i}`, ok: true }));
  writeFileSync(file, `${written.join('\n')}\n`, 'utf8');
  const audit = createAudit();
  const left = rows(file);
  assert.equal(left.length, 100, 'kept at most 100');
  assert.equal(left[0].at, 'x-30', 'the oldest 30 rows are the ones dropped');
  assert.equal(left.at(-1)!.at, 'x-129');
  audit.close();
});

test('an audit that cannot write only logs: a step of the agent never fails because of it', () => {
  const home = temp('evocu-audit-broken-');
  const blocker = join(home, 'not-a-directory');
  writeFileSync(blocker, 'a plain file, not a folder', 'utf8');
  process.env.EVOCU_AUDIT_DIR = blocker;
  process.env.EVOCU_ACTIVITY_FILE = join(home, 'activity.json');
  process.env.EVOCU_APPEARANCE_FILE = join(home, 'appearance.json');
  writeFileSync(process.env.EVOCU_APPEARANCE_FILE, '{}', 'utf8');
  forgetAppearance();
  const notes: string[] = [];
  const audit = createAudit({ log: text => notes.push(text) });
  assert.doesNotThrow(() => audit.record(entry({ action: 'shot', image: Buffer.from('png') })));
  assert.ok(notes.some(text => text.includes('审计目录建不出来')), notes.join(' / '));
  audit.close();
});

test('an audit that is turned off, or already closed, writes nothing and breaks nothing', () => {
  const off = setup({ auditLog: { enabled: false } });
  const quiet = createAudit();
  quiet.record(entry());
  assert.deepEqual(readdirSync(off.root), [], 'nothing on disk');
  quiet.close();

  const on = setup();
  const audit = createAudit();
  audit.record(entry());
  audit.close();
  audit.record(entry({ action: 'open', app: '微信' }));
  assert.equal(dayRows(on.root, NOON).length, 1, 'closed audits keep quiet');
});
test('maxLogMB: the oldest day files go first once the day logs are too big in total', () => {
  const s = setup({ auditLog: { maxLogMB: 1, retentionDays: 365 } });
  // Three past day files, each ~0.6MB; today's file must never be dropped even when it alone exceeds the cap.
  const stamp = (back: number) => { const at = new Date(); at.setDate(at.getDate() - back); return join(s.root, dayName(at)); };
  const body = 'x'.repeat(600 * 1024) + '\n';
  for (const back of [3, 2, 1]) writeFileSync(stamp(back), body, 'utf8');
  const todayFile = join(s.root, dayName(new Date()));
  writeFileSync(todayFile, body, 'utf8');
  const audit = createAudit();
  // 1MB cap over ~1.8MB of past files: the two oldest go, the newest past day (0.6MB) fits.
  assert.ok(!existsSync(stamp(3)), 'the oldest day file is gone');
  assert.ok(!existsSync(stamp(2)), 'the next oldest is gone too');
  assert.ok(existsSync(stamp(1)), 'the newest past day fits under the cap');
  assert.ok(existsSync(todayFile), "today's file is never pruned while it is being written");
  audit.close();
});

test('maxLogMB: 0 disables the total-size cap', () => {
  const s = setup({ auditLog: { maxLogMB: 0, retentionDays: 365 } });
  // A recent past day (so retentionDays keeps it) that is large; with the cap off it must survive.
  const at = new Date(); at.setDate(at.getDate() - 2);
  const old = join(s.root, dayName(at));
  writeFileSync(old, 'x'.repeat(2 * 1024 * 1024) + '\n', 'utf8');
  const audit = createAudit();
  assert.ok(existsSync(old), 'with the cap off, a large old day file is left alone');
  audit.close();
});

test('maxLogMB: nothing is dropped while the total is under the cap', () => {
  const s = setup({ auditLog: { maxLogMB: 200, retentionDays: 365 } });
  const at = new Date(); at.setDate(at.getDate() - 2);
  const a = join(s.root, dayName(at));
  const b = join(s.root, 'audit-2020-01-02.jsonl');
  writeFileSync(a, '{}\n', 'utf8');
  writeFileSync(b, '{}\n', 'utf8');
  const audit = createAudit();
  assert.ok(existsSync(a), 'small recent files well under 200MB are untouched');
  audit.close();
});

test('every record is written twice: the legacy audit-YYYY-MM-DD.jsonl and the trace segment agree', () => {
  const s = setup();
  const audit = createAudit();
  audit.record(entry());
  const legacy = join(s.root, dayName(NOON));
  assert.ok(existsSync(legacy), '旧路径的日文件还在写（别的窗口按它读）');
  const rowsInFile = rows(legacy);
  assert.equal(rowsInFile.length, 1);
  const [segment] = traceSegmentsFor(s.root, NOON);
  const traced = readTraceFile(join(s.root, segment!));
  assert.equal(traced.length, 1);
  assert.equal(auditRecordToLine(traced[0]!), auditRecordToLine(rowsInFile[0] as unknown as AuditRecord), '同一时刻两边的记录一致');
  audit.close();
});

test('a failed trace append does not advance the encoder: the next record still decodes', () => {
  const s = setup();
  const notes: string[] = [];
  const audit = createAudit({ log: text => notes.push(text) });
  audit.record(entry({ app: '微信', action: 'click' }));
  const [segment] = traceSegmentsFor(s.root, NOON);
  const tracePath = join(s.root, segment!);
  const backup = join(s.root, 'trace-backup.bin');
  renameSync(tracePath, backup);
  mkdirSync(tracePath); // 同名目录占位：追加必然失败
  audit.record(entry({ app: '记事本', action: 'type', key: 'x', text: '你好' }));
  assert.ok(notes.some(text => text.startsWith('审计没写进去')), '失败只记日志：' + notes.join(' / '));
  rmSync(tracePath, { recursive: true });
  renameSync(backup, tracePath);
  audit.record(entry({ app: '记事本', action: 'key', key: 'Enter' }));
  const traced = readTraceFile(tracePath);
  assert.deepEqual(traced.map(record => record.action), ['click', 'key'], '写失败的那条不占编码器状态，下一条接着能解码');
  assert.equal(rows(join(s.root, dayName(NOON))).length, 3, '三条都还在旧 JSONL 里，一条不丢');
  audit.close();
});

test('a trace segment number taken by another process is skipped, not overwritten', () => {
  const s = setup();
  const audit = createAudit();
  const day = '2026-11-24';
  const taken = join(s.root, 'trace-' + day + '.1.trc');
  const real = fs.openSync;
  let tripped = false;
  fs.openSync = function (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number {
    if (!tripped && String(path) === taken && flags === 'wx') {
      tripped = true;
      real.call(fs, taken, 'w'); // 另一个进程抢先建了 1 号
      return real.call(fs, taken, flags, mode);
    }
    return real.call(fs, path, flags, mode);
  } as typeof fs.openSync;
  syncBuiltinESMExports();
  try { audit.record(entry()); }
  finally { fs.openSync = real; syncBuiltinESMExports(); }
  assert.equal(tripped, true, '确实撞上了 1 号');
  assert.deepEqual(traceSegmentsFor(s.root, NOON), ['trace-' + day + '.1.trc', 'trace-' + day + '.2.trc']);
  assert.equal(readFileSync(taken, 'utf8'), '', '1 号还是别人的空段，没被覆盖');
  assert.equal(readTraceFile(join(s.root, 'trace-' + day + '.2.trc')).length, 1, '自己写进 2 号段');
  assert.equal(rows(join(s.root, dayName(NOON))).length, 1);
  audit.close();
});

test('pruneShots keeps screenshots that are still referenced; only unreferenced oldest ones are dropped', () => {
  const s = setup({ auditLog: { retentionDays: 36500, maxScreenshotsMB: 20 } });
  mkdirSync(join(s.root, 'shots'), { recursive: true });
  const keep = '20260101-000000-000-1.png';
  const drop = '20260102-000000-000-2.png';
  writeFileSync(join(s.root, 'shots', keep), Buffer.alloc(11 * 1024 * 1024));
  writeFileSync(join(s.root, 'shots', drop), Buffer.alloc(11 * 1024 * 1024));
  writeFileSync(join(s.root, 'audit-2026-01-01.jsonl'),
    JSON.stringify({ at: '2026-01-01T10:00:00.000+08:00', shot: 'shots/' + keep, app: '微信' }) + '\n', 'utf8');
  createAudit();
  assert.ok(existsSync(join(s.root, 'shots', keep)), '被旧日 JSONL 引用的截图不删');
  assert.ok(!existsSync(join(s.root, 'shots', drop)), '没被引用的最旧截图让位');
});

test('sweepBlobs keeps blobs referenced by broken trace lines, and gives up entirely when a segment cannot be read', () => {
  const s = setup({ auditLog: { retentionDays: 36500, maxScreenshotsMB: 20 } });
  mkdirSync(join(s.root, 'shots', 'blobs'), { recursive: true });
  const kept = join(s.root, 'shots', 'blobs', 'aaaaaaaaaaaaaaaa.png');
  const loose = join(s.root, 'shots', 'blobs', 'bbbbbbbbbbbbbbbb.png');
  writeFileSync(kept, Buffer.from([1, 2, 3]));
  writeFileSync(loose, Buffer.from([4, 5, 6]));
  writeFileSync(join(s.root, 'trace-2026-12-01.1.trc'),
    '{"t":"h","v":1}\n{"bad json ...,"shot":"shots/blobs/aaaaaaaaaaaaaaaa.png"\n', 'utf8');
  createAudit();
  assert.ok(existsSync(kept), '坏行里提到的 blob 不删');
  assert.ok(!existsSync(loose), '没人引用的 blob 删掉');

  const broken = setup({ auditLog: { retentionDays: 36500, maxScreenshotsMB: 20 } });
  mkdirSync(join(broken.root, 'shots', 'blobs'), { recursive: true });
  const loose2 = join(broken.root, 'shots', 'blobs', 'cccccccccccccccc.png');
  writeFileSync(loose2, Buffer.from([7, 8, 9]));
  const oldShot = join(broken.root, 'shots', '20261101-000000-000-1.png');
  writeFileSync(oldShot, Buffer.alloc(21 * 1024 * 1024));
  writeFileSync(join(broken.root, 'trace-2026-12-01.1.trc.gz'), Buffer.from('not gzip at all'));
  const notes: string[] = [];
  createAudit({ log: text => notes.push(text) });
  assert.ok(existsSync(loose2), '有段解压失败就不知道谁被引用：整次不回收 blob');
  assert.ok(existsSync(oldShot), '同样不删任何截图');
  assert.ok(notes.some(text => text.startsWith('审计引用读不出来：')), '失败要留日志：' + notes.join(' / '));
});

const traceDay = (at: Date) => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
/** 造一段可直接 encodeTrace 的记录（全部字段齐全，时间戳本地 ISO 带偏移）。 */
function traceRecords(at: Date, count: number, action = 'click'): AuditRecord[] {
  const off = -at.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const stamp = (date: Date) => `${traceDay(date)}T${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}${sign}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
  return Array.from({ length: count }, (_, i) => ({
    at: stamp(new Date(at.getTime() + i * 1000)),
    session: 's', turn: 1, tool: 'desktop', action, app: '微信', exe: '', title: '',
    x: null, y: null, x2: null, y2: null, double: false, right: false, key: '', modifiers: [],
    text: '', direction: '', seconds: 0, ok: true, result: '', reason: '', shot: '',
  }));
}

test('maxEntries never drops a corrupted or half-written trace segment, only trims confirmed-clean old ones', () => {
  const s = setup({ auditLog: { maxEntries: 100, retentionDays: 365 } });
  const at = new Date();
  const day = traceDay(at);
  // 最早的 1 号段是坏段（有效前缀 + 写到一半的半行），后两段各 60 步：可读的共 120 步，超 20。
  const corrupt = join(s.root, `trace-${day}.1.trc`);
  const corruptBody = encodeTrace(traceRecords(at, 10)).slice(0, -12);
  writeFileSync(corrupt, corruptBody, 'utf8');
  const second = join(s.root, `trace-${day}.2.trc`);
  writeFileSync(second, encodeTrace(traceRecords(at, 60)), 'utf8');
  const third = join(s.root, `trace-${day}.3.trc`);
  writeFileSync(third, encodeTrace(traceRecords(at, 60)), 'utf8');
  const audit = createAudit();
  assert.ok(existsSync(corrupt), '损坏/半行段永远不删');
  assert.equal(readFileSync(corrupt, 'utf8'), corruptBody, '坏段字节原样保留');
  assert.equal(readTraceFile(second).length, 40, '只从确认干净的旧段裁掉超出的 20 步');
  assert.equal(readTraceFile(third).length, 60, '干净的新段没被动过');
  audit.close();
});

test('maxEntries keeps the active trace segment and keeps appending to it after older segments are trimmed', () => {
  const s = setup({ auditLog: { maxEntries: 100, retentionDays: 365 } });
  const audit = createAudit();
  const at = new Date();
  const day = traceDay(at);
  audit.record(entry({ at, action: 'click' }));
  audit.record(entry({ at: new Date(at.getTime() + 1), action: 'key', key: 'a' }));
  const active = `trace-${day}.1.trc`;
  assert.deepEqual(traceSegmentsFor(s.root, at), [active]);
  // 两个干净的旧段，各 100 步：加活跃段 2 步共 202 步，超 102。
  writeFileSync(join(s.root, `trace-${day}.2.trc`), encodeTrace(traceRecords(at, 100, 'open')), 'utf8');
  writeFileSync(join(s.root, `trace-${day}.3.trc`), encodeTrace(traceRecords(at, 100, 'open')), 'utf8');
  const realNow = Date.now;
  Date.now = () => realNow() + 120_000; // 触发每分钟一次的 clean()
  try { audit.record(entry({ at: new Date(at.getTime() + 2), action: 'press', key: 'Enter' })); }
  finally { Date.now = realNow; }
  assert.ok(existsSync(join(s.root, active)), '活跃热段不参与删除');
  assert.ok(!existsSync(join(s.root, `trace-${day}.2.trc`)), '旧段 2 先让位');
  assert.equal(readTraceFile(join(s.root, active)).length, 3, '活跃段 3 步都能解码');
  audit.record(entry({ at: new Date(at.getTime() + 3), action: 'click' }));
  assert.equal(readTraceFile(join(s.root, active)).length, 4, '裁剪之后仍继续写进同一个活跃段');
  assert.deepEqual(traceSegmentsFor(s.root, at), [active, `trace-${day}.3.trc`], '不因裁剪另起新段');
  audit.close();
});

test('a failed trace append truncates the half line it left, so the next good record still decodes', () => {
  const s = setup();
  const notes: string[] = [];
  const audit = createAudit({ log: text => notes.push(text) });
  const at = new Date();
  audit.record(entry({ at, action: 'click' }));
  const [segment] = traceSegmentsFor(s.root, at);
  const tracePath = join(s.root, segment!);
  const before = readFileSync(tracePath, 'utf8');
  const realAppend = fs.appendFileSync;
  let tripped = false;
  fs.appendFileSync = function (path: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions): void {
    if (!tripped && String(path) === tracePath) {
      tripped = true;
      realAppend.call(fs, tracePath, '["a",12,1,"half', 'utf8'); // 只写进半行就失败
      throw new Error('disk full');
    }
    realAppend.call(fs, path, data, options);
  };
  syncBuiltinESMExports();
  try { audit.record(entry({ at: new Date(at.getTime() + 1), action: 'type', key: 'x', text: '你好' })); }
  finally { fs.appendFileSync = realAppend; syncBuiltinESMExports(); }
  assert.ok(tripped, '追加失败路径跑到了');
  assert.ok(notes.some(text => text.startsWith('审计没写进去')), '失败只记日志：' + notes.join(' / '));
  assert.equal(readFileSync(tracePath, 'utf8'), before, '半行被截回上一条完整帧');
  audit.record(entry({ at: new Date(at.getTime() + 2), action: 'key', key: 'Enter' }));
  assert.deepEqual(readTraceFile(tracePath).map(record => record.action), ['click', 'key'], '下一条好记录接在干净边界后');
  audit.close();
});

test('a first trace append that fails leaves no empty segment behind', () => {
  const s = setup();
  const audit = createAudit();
  const at = new Date();
  const day = traceDay(at);
  const tracePath = join(s.root, `trace-${day}.1.trc`);
  const realAppend = fs.appendFileSync;
  let tripped = false;
  fs.appendFileSync = function (path: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions): void {
    if (!tripped && String(path) === tracePath) { tripped = true; throw new Error('disk full'); }
    realAppend.call(fs, path, data, options);
  };
  syncBuiltinESMExports();
  try { audit.record(entry({ at, action: 'click' })); }
  finally { fs.appendFileSync = realAppend; syncBuiltinESMExports(); }
  assert.ok(tripped, '追加失败路径跑到了');
  assert.deepEqual(traceSegmentsFor(s.root, at), [], 'claimTraceSegment 建的空段已清理');
  audit.record(entry({ at: new Date(at.getTime() + 1), action: 'key', key: 'a' }));
  assert.deepEqual(traceSegmentsFor(s.root, at), [`trace-${day}.1.trc`], '下一条记录重新拿号，只留一个干净段');
  assert.equal(readTraceFile(join(s.root, `trace-${day}.1.trc`)).length, 1);
  audit.close();
});

test('audit enriches result and audit-live detail with ms, error code, and policy without breaking the 23-field JSONL contract', () => {
  const s = setup({ activity: { sessionId: 's-meta', turn: 1 } });
  const audit = createAudit();
  audit.record(entry({ ok: false, result: '被权限拦截', ms: 42.4, code: 'ELEVATED', policy: 'app-policies' }));
  const [row] = dayRows(s.root, NOON);
  assert.deepEqual(
    Object.keys(row),
    ['at', 'session', 'turn', 'tool', 'action', 'app', 'exe', 'title', 'x', 'y', 'x2', 'y2', 'double', 'right', 'key', 'modifiers', 'text', 'direction', 'seconds', 'ok', 'result', 'reason', 'shot'],
    'JSONL keeps the exact 23-field contract',
  );
  assert.equal(row.result, '[ELEVATED · policy:app-policies · 42ms] 被权限拦截');
  const liveLine = readFileSync(join(s.root, 'audit-live.tsv'), 'utf8').split(/\r?\n/).filter(Boolean).at(-1)!;
  const cells = liveLine.split('\t');
  assert.equal(cells.length, 12, 'audit-live.tsv keeps 12 columns');
  assert.deepEqual(cells.slice(9), ['', '', ''], 'the effort columns stay on the row, empty without a state file');
  assert.match(cells[4]!, /ELEVATED · policy:app-policies · 42ms/);

  // Concealed content tools keep content hidden even when ms is supplied.
  audit.record(entry({ tool: 'page_read', action: 'page_read', ok: true, result: 'secret text', ms: 15 }));
  const second = dayRows(s.root, NOON).at(-1)!;
  assert.equal(second.result, '‹内容已隐去 11 字，不入审计›');

  // Successful desktop uia and procedure_run results may contain page/control tokens: redact them too.
  audit.record(entry({ tool: 'desktop', action: 'uia', ok: true, result: 'V07-TOKEN-8842', ms: 20 }));
  assert.equal(dayRows(s.root, NOON).at(-1)!.result, '‹内容已隐去 14 字，不入审计›');
  audit.record(entry({ tool: 'procedure_run', action: 'procedure_run', ok: true, result: '{"values":{"token":"V07-TOKEN-8842"}}', ms: 469 }));
  assert.equal(dayRows(s.root, NOON).at(-1)!.result, '[469ms] ‹内容已隐去 37 字，不入审计›');
  // Failed procedure_run is concealed too; its error-code/duration summary stays debuggable.
  audit.record(entry({ tool: 'procedure_run', action: 'procedure_run', ok: false, result: '找不到按钮', ms: 53, code: 'DESKTOP_STOPPED' }));
  assert.equal(dayRows(s.root, NOON).at(-1)!.result, '[DESKTOP_STOPPED · 53ms] ‹内容已隐去 5 字，不入审计›');
  audit.close();
});
