import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { auditRecordToLine, encodeTrace, type AuditRecord } from '../src/trace/codec.ts';

const CLI = join(process.cwd(), 'src', 'cli.ts');
const made: string[] = [];
function temp(name: string): string { const dir = mkdtempSync(join(tmpdir(), name)); made.push(dir); return dir; }
test.after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const sandbox = temp('evocu-cli-env-');
function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, EVOCU_APPEARANCE_FILE: join(sandbox, 'appearance.json'), EVOCU_ACTIVITY_FILE: join(sandbox, 'activity.json'), ...env },
    timeout: 30000,
  });
}
const dataAudit = (data: string) => { const dir = join(data, 'audit'); mkdirSync(dir, { recursive: true }); return dir; };
const DAY = '2026-11-24';
function record(patch: Partial<AuditRecord> = {}): AuditRecord {
  return {
    at: '2026-11-24T10:00:00.000+08:00', session: 's1', turn: 1, tool: 'desktop', action: 'click',
    app: '微信', exe: '', title: '', x: 412, y: 238, x2: null, y2: null, double: false, right: false,
    key: '', modifiers: [], text: '', direction: '', seconds: 0, ok: true, result: '点了 (412,238)', reason: '', shot: '',
    ...patch,
  };
}
const parsed = (stdout: string) => stdout.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line) as Record<string, unknown>);

test('trace export --data reads <data>/audit, not EVOCU_AUDIT_DIR', () => {
  const data = temp('evocu-cli-data-');
  const dir = dataAudit(data);
  writeFileSync(join(dir, 'trace-' + DAY + '.1.trc'), encodeTrace([record(), record({ action: 'type', app: '记事本', key: 'x', text: '你好' })]), 'utf8');
  const decoy = dataAudit(temp('evocu-cli-decoy-'));
  writeFileSync(join(decoy, 'trace-' + DAY + '.1.trc'), encodeTrace([record({ app: '别的程序' })]), 'utf8');
  const out = run(['trace', 'export', '--data', data, '--date', DAY], { EVOCU_AUDIT_DIR: decoy });
  assert.equal(out.status, 0, out.stderr);
  const rows = parsed(out.stdout);
  assert.deepEqual(rows.map(row => row.app), ['微信', '记事本'], '只读 --data 的目录，不读环境变量指着的假目录');
  assert.deepEqual(rows.map(row => row.action), ['click', 'type']);
});

test('trace export without --data still falls back to EVOCU_AUDIT_DIR (old behaviour)', () => {
  const dir = dataAudit(temp('evocu-cli-envdir-'));
  writeFileSync(join(dir, 'trace-' + DAY + '.1.trc'), encodeTrace([record({ app: '环境目录' })]), 'utf8');
  const out = run(['trace', 'export', '--date', DAY], { EVOCU_AUDIT_DIR: dir });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(parsed(out.stdout).map(row => row.app), ['环境目录']);
});

test('trace export does not repeat a step that was written to both audit-<day>.jsonl and the trace', () => {
  const data = temp('evocu-cli-twice-');
  const dir = dataAudit(data);
  const first = record();
  const second = record({ at: '2026-11-24T10:00:01.000+08:00', action: 'type', app: '记事本', key: 'x', text: '你好' });
  const third = record({ at: '2026-11-24T10:00:02.000+08:00', action: 'key', app: '记事本', key: 'Enter', x: null, y: null });
  writeFileSync(join(dir, 'audit-' + DAY + '.jsonl'), auditRecordToLine(first) + '\n' + auditRecordToLine(second) + '\n', 'utf8');
  writeFileSync(join(dir, 'trace-' + DAY + '.1.trc'), encodeTrace([first, second, third]), 'utf8');
  const out = run(['trace', 'export', '--data', data, '--date', DAY]);
  assert.equal(out.status, 0, out.stderr);
  const rows = parsed(out.stdout);
  assert.deepEqual(rows.map(row => row.action), ['click', 'type', 'key'], '两条双写只各出一次（哪怕轨迹把 text 隐去），JSONL 漏记的那条从轨迹补上');
});

test('trace export does not cancel same-millisecond records whose text differs', () => {
  const data = temp('evocu-cli-text-key-');
  const dir = dataAudit(data);
  const first = record({ action: 'type', app: '记事本', key: 'x', text: 'aaa' });
  const second = record({ action: 'type', app: '记事本', key: 'x', text: 'bbb' });
  writeFileSync(join(dir, 'audit-' + DAY + '.jsonl'), auditRecordToLine(first) + '\n', 'utf8');
  writeFileSync(join(dir, 'trace-' + DAY + '.1.trc'), encodeTrace([second], { redact: null }), 'utf8');
  const out = run(['trace', 'export', '--data', data, '--date', DAY]);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(parsed(out.stdout).map(row => row.text), ['aaa', 'bbb'], '两条同毫秒不同类型的文本都保留');
});

test('trace export skips broken trace lines and broken legacy JSONL lines instead of failing the day', () => {
  const data = temp('evocu-cli-broken-line-');
  const dir = dataAudit(data);
  writeFileSync(join(dir, 'audit-' + DAY + '.jsonl'),
    auditRecordToLine(record()) + '\n{这一行断了\n' + auditRecordToLine(record({ action: 'key', key: 'Enter' })) + '\n', 'utf8');
  writeFileSync(join(dir, 'trace-' + DAY + '.1.trc'),
    encodeTrace([record(), record({ action: 'type', key: 'x', text: '你好' })]) + '{"半行没有收尾\n', 'utf8');
  const out = run(['trace', 'export', '--data', data, '--date', DAY]);
  assert.equal(out.status, 0, out.stderr);
  const rows = parsed(out.stdout);
  assert.deepEqual(rows.map(row => row.action), ['click', 'key', 'type'], '三条好记录都在，两条坏行跳过');
});

test('trace export reads a day that only has the old audit-<day>.jsonl (no trace segments)', () => {
  const data = temp('evocu-cli-legacy-');
  const dir = dataAudit(data);
  writeFileSync(join(dir, 'audit-' + DAY + '.jsonl'), auditRecordToLine(record({ app: '旧账本' })) + '\n', 'utf8');
  const out = run(['trace', 'export', '--data', data, '--date', DAY]);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(parsed(out.stdout).map(row => row.app), ['旧账本']);
  const md = run(['trace', 'export', '--data', data, '--date', DAY, '--format', 'md']);
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /# 审计回放 2026-11-24/);
  assert.match(md.stdout, /共 1 步/);
});

test('a corrupt .trc.gz fails the command with a clear message and does not hang', () => {
  const data = temp('evocu-cli-bad-gz-');
  const dir = dataAudit(data);
  writeFileSync(join(dir, 'trace-' + DAY + '.1.trc.gz'), Buffer.from('not gzip at all'), 'utf8');
  const out = run(['trace', 'export', '--data', data, '--date', DAY]);
  assert.notEqual(out.status, 0, '解压不了不能当成功');
  assert.notEqual(out.signal, 'SIGTERM', '不能靠超时挂死');
  assert.match(out.stderr, /轨迹读不出来：/);
  assert.match(out.stderr, new RegExp('trace-' + DAY + '\\.1\\.trc\\.gz'));
});

test('trace export reports an empty --data directory instead of printing nothing quietly', () => {
  const data = temp('evocu-cli-empty-');
  dataAudit(data);
  const out = run(['trace', 'export', '--data', data]);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /没有可导出的轨迹：/);
  assert.equal(out.stdout, '');
});

test('trace export --date for a day with no records says so', () => {
  const data = temp('evocu-cli-missing-day-');
  const dir = dataAudit(data);
  writeFileSync(join(dir, 'trace-2026-11-23.1.trc'), encodeTrace([record({ at: '2026-11-23T10:00:00.000+08:00' })]), 'utf8');
  const out = run(['trace', 'export', '--data', data, '--date', DAY]);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /没找到 2026-11-24 的审计记录：/);
});

test('trace distill --data works on an old JSONL-only day and on trace segments', () => {
  const legacy = temp('evocu-cli-distill-legacy-');
  const legacyDir = dataAudit(legacy);
  writeFileSync(join(legacyDir, 'audit-' + DAY + '.jsonl'), auditRecordToLine(record({ app: '记事本' })) + '\n', 'utf8');
  const fromJsonl = run(['trace', 'distill', '--data', legacy, '--date', DAY]);
  assert.equal(fromJsonl.status, 0, fromJsonl.stderr);
  const draft = JSON.parse(fromJsonl.stdout) as { steps?: Array<{ click?: { x?: number; y?: number } }> };
  assert.equal(draft.steps?.length, 1, '旧 JSONL 也能蒸馏出草稿');
  assert.deepEqual(draft.steps?.[0]?.click, { x: 412, y: 238 }, '旧 JSONL 里的点击照样蒸成 click 步骤');

  const traced = temp('evocu-cli-distill-trace-');
  const traceDir = dataAudit(traced);
  writeFileSync(join(traceDir, 'trace-' + DAY + '.1.trc'), encodeTrace([record({ app: '记事本' })]), 'utf8');
  const fromTrace = run(['trace', 'distill', '--data', traced, '--date', DAY]);
  assert.equal(fromTrace.status, 0, fromTrace.stderr);
  assert.deepEqual(JSON.parse(fromTrace.stdout), JSON.parse(fromJsonl.stdout), '同一条记录，两边蒸出来的草稿一样');
});

test('trace distill with no data at all reports an empty directory', () => {
  const data = temp('evocu-cli-distill-empty-');
  dataAudit(data);
  const out = run(['trace', 'distill', '--data', data]);
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /没有可蒸馏的轨迹：/);
});
