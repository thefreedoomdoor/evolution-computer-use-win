// bench/evocu-bench/ab/run-ab.ts
// v0.9 real-LLM A/B runner (plan §8.1): three thinking-effort groups × tasks T1/T3/T4/T5/T7 × N repeats.
//
// Usage (on the VM, with Windows paths passed explicitly):
//   node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/ab/run-ab.ts \
//     --dsh "C:\\Users\\Administrator\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd" \
//     --profile evocu-ab --patch C:\\ab\\overlay.yml --permission-mode danger-full-access
// Regenerate the markdown only from a saved results JSON:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/ab/run-ab.ts \
//     --from-results artifacts/evocu-bench/ab/results.json --md-only

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as os from 'node:os';
import { parseArgs } from 'node:util';
import type { ChildProcess } from 'node:child_process';
import type { DesktopDriver } from '../../../src/desktop/driver.ts';
import { createBenchDriver, killProcess, spawnWinFormsTarget } from '../lib/harness.ts';
import { startTargetServer, type TargetServer } from '../targets/server.mjs';
import { generateLedgerRows } from '../targets/data.mjs';
import { buildReport, gateSummary } from './report.ts';
import { buildPrompt, promptSha256 } from './prompts.ts';
import {
  AB_MODEL, groupChildEnv, groupDataDirOf, groupHomeDir, groupOf, groupViews, prepareGroupHome, writeGroupConfig,
} from './config.ts';
import { summarizeEvents, parseNdjson, emptyUsage } from './events.ts';
import { buildSteps, readSessionAnalysis } from './session.ts';
import { diffAuditLines, parseAuditRows, readAuditLines, summarizeAudit } from './audit.ts';
import { emptyTargetState, gradeT1, gradeT3, gradeT4, gradeT5, gradeT7, type GradeResult } from './grade.ts';
import { buildDshArgs, probeDshVersion, runDsh, type ProcessResult } from './dsh.ts';
import { inspectT7Procedures, seedT7Procedure } from './t7.ts';
import {
  AB_TASK_IDS, GROUP_IDS,
  type AbResults, type AbResultsMeta, type AbRunRecord, type AbTargetState, type AbTaskId, type GroupId,
} from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const DEFAULT_OUT = join(REPO_ROOT, 'artifacts', 'evocu-bench', 'ab', 'results.json');
const DEFAULT_MD = join(REPO_ROOT, 'bench', 'evocu-bench', 'AB-THINKING.md');
const DEFAULT_DSH = 'dsh';
const DEFAULT_APPROVAL_POLICY = 'never';
const DEFAULT_TIMEOUT_MS = 900_000;

/** Fixed WinForms window titles (also written in the prompts so the agent can find the window). */
const TARGET_TITLES: Partial<Record<AbTaskId, string>> = { t3: 'EvoCU-Bench-T3', t5: 'EvoCU-Bench-T5' };
const TARGET_SCRIPTS: Partial<Record<AbTaskId, string>> = {
  t3: join(REPO_ROOT, 'bench', 'evocu-bench', 'targets', 't3-winforms.ps1'),
  t5: join(REPO_ROOT, 'bench', 'evocu-bench', 'targets', 't5-ledger-winforms.ps1'),
};

const sleep = (ms: number) => new Promise<void>((done) => { const t = setTimeout(done, ms); t.unref?.(); });

interface CliValues {
  dsh?: string; profile?: string; patch?: string[]; 'permission-mode'?: string; 'approval-policy'?: string;
  groups?: string; tasks?: string; repeats?: string; 'data-root'?: string; out?: string; md?: string;
  'from-results'?: string; 'md-only'?: boolean; 'sessions-dir'?: string; 'dsh-home'?: string; 'timeout-ms'?: string;
  'base-url'?: string; 'env-note'?: string; help?: boolean;
}

function usage(): string {
  return [
    'Usage: node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/ab/run-ab.ts [options]',
    '',
    '  --dsh <path|name>            dsh 可执行文件（默认 dsh；.cmd 会经 cmd.exe 启动）',
    '  --profile <name>            DSH profile（运行模式必填，如 evocu-ab）',
    '  --patch <overlay>           额外 overlay（可重复）',
    '  --permission-mode <preset>  传给 dsh 的 --permission-mode（可选）',
    '  --approval-policy <policy>  --approval-policy 值（默认 never）',
    '  --groups <a,b,c>            默认 follow-host,adaptive,fast',
    '  --tasks <t1,t3,t4,t5,t7>    默认 t1,t3,t4,t5,t7',
    '  --repeats <n>               每组每题重复次数（默认 3）',
    '  --data-root <dir>           每组数据根（默认 <out 同目录>/data）',
    '  --out <results.json>        默认 artifacts/evocu-bench/ab/results.json（raw/*.ndjson、*.stderr.log 写在其同目录 raw/）',
    '  --md <AB-THINKING.md>       报告输出（默认 bench/evocu-bench/AB-THINKING.md）',
    '  --sessions-dir <dir>        DSH 会话根（默认 ~/.dsh/sessions）',
    '  --dsh-home <dir>            真实 DSH home（默认 ~/.dsh；每组 home 的 .dsh 链接指向它）',
    '  --timeout-ms <n>            单次 run 超时（默认 900000）',
    '  --base-url <url>            复用已在运行的靶场（默认自启 targets/server.mjs）',
    '  --env-note <text>           报告「运行环境」备注（如 VM Win11）',
    '  --from-results <json>       不运行，只从 results.json 重新生成报告',
    '  --md-only                   配合 --from-results（--from-results 存在时自动进入该模式）',
    '  -h, --help                  显示本帮助',
  ].join('\n');
}

function parseTaskList(raw: string | undefined): AbTaskId[] {
  const tokens = (raw ?? AB_TASK_IDS.join(',')).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const out: AbTaskId[] = [];
  for (const token of tokens) {
    if (!(AB_TASK_IDS as string[]).includes(token)) throw new Error(`未知任务：${token}（可选：${AB_TASK_IDS.join(',')}）`);
    if (!out.includes(token as AbTaskId)) out.push(token as AbTaskId);
  }
  if (out.length === 0) throw new Error('任务列表为空');
  return out;
}

function parseGroupList(raw: string | undefined): GroupId[] {
  const tokens = (raw ?? GROUP_IDS.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  const out: GroupId[] = [];
  for (const token of tokens) {
    const group = groupOf(token);
    if (!group) throw new Error(`未知分组：${token}（可选：${GROUP_IDS.join(',')}）`);
    if (!out.includes(group)) out.push(group);
  }
  if (out.length === 0) throw new Error('分组列表为空');
  return out;
}

async function httpJson<T>(baseUrl: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path} -> HTTP ${res.status}：${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

async function resetTarget(baseUrl: string): Promise<void> {
  await httpJson<{ ok: boolean }>(baseUrl, '/api/ab/reset', { method: 'POST' });
}

async function getTargetState(baseUrl: string): Promise<AbTargetState> {
  const raw = await httpJson<Partial<AbTargetState>>(baseUrl, '/api/ab/state');
  const list = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter((item) => item !== null && typeof item === 'object') as Array<Record<string, unknown>> : []);
  return { exam: list(raw.exam), card: list(raw.card), ticket: list(raw.ticket), approval: list(raw.approval) };
}

async function waitForWindowTitle(driver: DesktopDriver, title: string, timeoutMs = 12_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const res = await driver.call('windows', {}) as { windows?: Array<{ title: string }> };
    if (res.windows?.some((w) => w.title === title)) return;
    await sleep(150);
  }
  throw new Error(`WinForms 靶场窗口未出现：${title}`);
}

async function readJsonWhenReady(file: string, waitMs = 2500): Promise<unknown> {
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    if (existsSync(file)) {
      try {
        const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
        if (text.trim()) return JSON.parse(text);
      } catch { /* 可能还在写，重试 */ }
    }
    await sleep(100);
  }
  return null;
}

interface RunContext {
  baseUrl: string; dsh: string; profile: string; patches: string[]; approvalPolicy: string; permissionMode: string | null;
  dataRoot: string; rawDir: string; sessionsDir: string; dshHome: string; timeoutMs: number;
  driver(): DesktopDriver;
}

async function runOnce(ctx: RunContext, group: GroupId, task: AbTaskId, repeat: number, totalRepeats: number): Promise<AbRunRecord> {
  // groupDir is the isolated HOME for the dsh/MCP children; state lives in <groupDir>/.evolution-computer-use.
  const groupDir = groupHomeDir(ctx.dataRoot, group);
  const groupDataDir = groupDataDirOf(groupDir);
  const runId = `${group}-${task}-r${repeat}`;
  const runDir = join(ctx.dataRoot, 'runs', runId);
  const cwd = join(runDir, 'cwd');
  mkdirSync(cwd, { recursive: true });
  const prompt = buildPrompt(task, ctx.baseUrl);
  const promptSha = promptSha256(prompt);
  const startedAt = new Date().toISOString();
  const rawNdjson = join(ctx.rawDir, `${runId}.ndjson`);
  const rawStderr = join(ctx.rawDir, `${runId}.stderr.log`);
  const auditFile = join(groupDataDir, 'audit', 'audit-live.tsv');
  const title = TARGET_TITLES[task];
  const outFile = join(runDir, `${task}-out.json`);

  let preError: string | null = null;
  let winforms: ChildProcess | undefined;
  let processResult: ProcessResult = { stdout: '', stderr: '', exitCode: null, timedOut: false, error: null };
  let durationMs = 0;
  let grade: GradeResult = { passed: false, checks: [{ name: 'run', ok: false, detail: '未执行' }], detail: '未执行' };
  let state: AbTargetState = emptyTargetState();
  let auditBefore: string[] = [];
  let auditAfter: string[] = [];

  try {
    if (task === 't7') {
      seedT7Procedure(groupDataDir);
    }
    if (task === 't3' || task === 't5') {
      const script = TARGET_SCRIPTS[task]!;
      if (process.platform !== 'win32') {
        preError = `${task.toUpperCase()} 需要 Windows 桌面（当前平台 ${process.platform}），无法启动 WinForms 靶场`;
      } else if (!title) {
        preError = `${task.toUpperCase()} 未配置窗口标题`;
      } else {
        try {
          winforms = spawnWinFormsTarget(script, ['-OutFile', outFile, '-Title', title]);
          await waitForWindowTitle(ctx.driver(), title);
        } catch (error) {
          preError = `启动 WinForms 靶场失败：${error instanceof Error ? error.message : String(error)}`;
        }
      }
    }

    if (!preError) {
      try {
        await resetTarget(ctx.baseUrl);
      } catch (error) {
        preError = `POST /api/ab/reset 失败：${error instanceof Error ? error.message : String(error)}`;
      }
    }

    if (!preError) {
      auditBefore = readAuditLines(auditFile);
      const env = groupChildEnv(group, groupDir);
      const args = buildDshArgs({ profile: ctx.profile, patches: ctx.patches, approvalPolicy: ctx.approvalPolicy, permissionMode: ctx.permissionMode, prompt });
      const t0 = Date.now();
      // Headless + MCP may linger after the final event: finish on `final` (with a short grace) and kill the tree.
      processResult = await runDsh(ctx.dsh, args, { cwd, env, timeoutMs: ctx.timeoutMs, finishOnFinal: true });
      durationMs = typeof processResult.finalMs === 'number' ? processResult.finalMs : Date.now() - t0;
      writeFileSync(rawNdjson, processResult.stdout, 'utf8');
      writeFileSync(rawStderr, processResult.stderr, 'utf8');
      auditAfter = readAuditLines(auditFile);
      await sleep(200);
      try {
        state = await getTargetState(ctx.baseUrl);
      } catch (error) {
        preError = `GET /api/ab/state 失败：${error instanceof Error ? error.message : String(error)}`;
      }
      if (!preError) {
        switch (task) {
          case 't1': grade = gradeT1(state); break;
          case 't4': grade = gradeT4(state); break;
          case 't7': grade = gradeT7(state, inspectT7Procedures(groupDataDir)); break;
          case 't3': grade = gradeT3(await readJsonWhenReady(outFile)); break;
          case 't5': grade = gradeT5(await readJsonWhenReady(outFile), generateLedgerRows(15)); break;
        }
      }
    }
    if (preError) {
      grade = { passed: false, checks: [{ name: `${runId} 前置步骤`, ok: false, detail: preError }], detail: `未通过：${preError}` };
    }
  } finally {
    await killProcess(winforms);
    if (!existsSync(rawNdjson)) writeFileSync(rawNdjson, processResult.stdout, 'utf8');
    if (!existsSync(rawStderr)) writeFileSync(rawStderr, processResult.stderr, 'utf8');
  }

  const ndjson = parseNdjson(processResult.stdout);
  const eventSummary = summarizeEvents(ndjson.events);
  if (processResult.stdout.trim().length === 0) {
    eventSummary.usage = emptyUsage();
    eventSummary.sessionId = null;
    eventSummary.finalSeen = false;
  }
  const sessionRead = readSessionAnalysis(ctx.sessionsDir, eventSummary.sessionId);
  const analysis = sessionRead.analysis;
  const auditNewLines = diffAuditLines(auditBefore, auditAfter);
  const auditSummary = summarizeAudit(auditNewLines);
  const steps = buildSteps(analysis?.requestEfforts ?? [], parseAuditRows(auditNewLines));
  const errorParts: string[] = [];
  if (preError) errorParts.push(preError);
  if (processResult.error) errorParts.push(processResult.error);
  if (processResult.timedOut) errorParts.push(`超时（${ctx.timeoutMs} ms）已终止`);

  const record: AbRunRecord = {
    group,
    task,
    repeat,
    startedAt,
    durationMs,
    exitCode: processResult.exitCode,
    timedOut: processResult.timedOut,
    success: grade.passed,
    checks: grade.checks,
    detail: grade.detail,
    sessionId: eventSummary.sessionId,
    events: {
      sessionSeen: eventSummary.sessionId !== null,
      finalSeen: eventSummary.finalSeen,
      stepEndCount: eventSummary.stepEndCount,
      malformedLines: ndjson.malformed,
    },
    usage: eventSummary.usage,
    steps,
    modelSelections: { count: analysis?.selections.length ?? 0, sequence: analysis?.selections ?? [] },
    sessionDetail: sessionRead.detail,
    audit: auditSummary,
    promptSha256: promptSha,
    rawNdjson,
    rawStderr,
    error: errorParts.length > 0 ? errorParts.join('；') : null,
  };
  console.log(`[ab] ${group}/${task} r${repeat}/${totalRepeats}: ${record.success ? 'PASS' : 'FAIL'}（${durationMs} ms，exit=${String(record.exitCode)}${record.timedOut ? '，超时' : ''}）${record.success ? '' : ` ${grade.detail.slice(0, 160)}`}`);
  return record;
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    options: {
      dsh: { type: 'string' }, profile: { type: 'string' }, patch: { type: 'string', multiple: true },
      'permission-mode': { type: 'string' }, 'approval-policy': { type: 'string' },
      groups: { type: 'string' }, tasks: { type: 'string' }, repeats: { type: 'string' },
      'data-root': { type: 'string' }, out: { type: 'string' }, md: { type: 'string' },
      'from-results': { type: 'string' }, 'md-only': { type: 'boolean' },
      'sessions-dir': { type: 'string' }, 'timeout-ms': { type: 'string' },
      'dsh-home': { type: 'string' },
      'base-url': { type: 'string' }, 'env-note': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });
  const values = parsed.values as CliValues;
  if (values.help) { console.log(usage()); process.exit(0); }
  const mdPath = resolve(values.md ?? DEFAULT_MD);

  // Regenerate-only mode: --from-results <json> (with or without --md-only) never spawns dsh.
  if (values['from-results']) {
    const from = resolve(values['from-results']);
    const results = JSON.parse(readFileSync(from, 'utf8')) as AbResults;
    if (!results || !Array.isArray(results.runs) || !results.meta) throw new Error(`不是有效的 results JSON：${from}`);
    const md = buildReport(results);
    mkdirSync(dirname(mdPath), { recursive: true });
    writeFileSync(mdPath, md, 'utf8');
    console.log(`[ab] 报告已从 ${from} 重新生成：${mdPath}`);
    console.log(`[ab] ${gateSummary(results)}`);
    process.exit(0);
  }
  if (values['md-only']) throw new Error('--md-only 需要同时提供 --from-results <results.json>');

  const tasks = parseTaskList(values.tasks);
  const groups = parseGroupList(values.groups);
  const repeats = Number(values.repeats ?? 3);
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error(`--repeats 必须是正整数：${String(values.repeats)}`);
  const timeoutMs = Number(values['timeout-ms'] ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`--timeout-ms 必须是正数：${String(values['timeout-ms'])}`);
  if (!values.profile) throw new Error('运行模式必须提供 --profile <name>（例如 evocu-ab）');
  const dsh = values.dsh ?? DEFAULT_DSH;
  const patches = values.patch ?? [];
  const approvalPolicy = values['approval-policy'] ?? DEFAULT_APPROVAL_POLICY;
  const permissionMode = values['permission-mode'] ?? null;
  const outPath = resolve(values.out ?? DEFAULT_OUT);
  const rawDir = join(dirname(outPath), 'raw');
  const dataRoot = resolve(values['data-root'] ?? join(dirname(outPath), 'data'));
  const sessionsDir = resolve(values['sessions-dir'] ?? join(os.homedir(), '.dsh', 'sessions'));
  const dshHome = resolve(values['dsh-home'] ?? join(os.homedir(), '.dsh'));
  mkdirSync(rawDir, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });

  let server: TargetServer | null = null;
  let baseUrl: string;
  if (values['base-url']) {
    baseUrl = values['base-url'].replace(/\/+$/, '');
  } else {
    server = await startTargetServer();
    baseUrl = server.baseUrl;
  }
  console.log(`[ab] target server: ${baseUrl}${server ? '' : '（复用外部靶场）'}`);
  console.log(`[ab] tasks=${tasks.join(',')} groups=${groups.join(',')} repeats=${repeats} dataRoot=${dataRoot}`);
  try {
    let helper: ReturnType<typeof createBenchDriver> | undefined;
    const ctx: RunContext = {
      baseUrl, dsh, profile: values.profile, patches, approvalPolicy, permissionMode,
      dataRoot, rawDir, sessionsDir, dshHome, timeoutMs,
      driver: () => {
        if (!helper) helper = createBenchDriver();
        return helper.driver;
      },
    };
    const dshVersion = await probeDshVersion(dsh, dataRoot);
    console.log(`[ab] dsh=${dsh} version=${dshVersion} profile=${values.profile} patches=${patches.length}`);
    const runs: AbRunRecord[] = [];
    try {
      for (const group of groups) {
        const groupDir = groupHomeDir(dataRoot, group);
        const groupDataDir = groupDataDirOf(groupDir);
        // 每组首次运行前写配置。
        prepareGroupHome(groupDir, dshHome);
        mkdirSync(groupDataDir, { recursive: true });
        writeGroupConfig(groupDataDir, group);
        mkdirSync(join(groupDir, 'runs'), { recursive: true });
        for (const task of tasks) {
          for (let repeat = 1; repeat <= repeats; repeat += 1) {
            const record = await runOnce(ctx, group, task, repeat, repeats);
            runs.push(record);
          }
        }
      }
    } finally {
      helper?.driver.stop();
    }
    const promptHashes: Partial<Record<AbTaskId, string>> = {};
    for (const task of tasks) promptHashes[task] = promptSha256(buildPrompt(task, baseUrl));
    const meta: AbResultsMeta = {
      generatedAt: new Date().toISOString(),
      model: AB_MODEL.name,
      declaredEfforts: [...AB_MODEL.declaredEfforts],
      os: `${os.platform()} ${os.release()}`,
      envNote: values['env-note'] ?? '',
      dshVersion,
      dshPath: dsh,
      profile: values.profile,
      patches,
      permissionMode,
      approvalPolicy,
      repeats,
      tasks,
      groups,
      baseUrl,
      dataRoot,
      sessionsDir,
      order: 'group → task → repeat',
      promptHashes,
    };
    const results: AbResults = { meta, groups: groupViews(), runs };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(results, null, 2) + '\n', 'utf8');
    const md = buildReport(results);
    mkdirSync(dirname(mdPath), { recursive: true });
    writeFileSync(mdPath, md, 'utf8');
    const passed = runs.filter((run) => run.success).length;
    console.log(`[ab] done: ${passed}/${runs.length} PASS`);
    console.log(`[ab] ${gateSummary(results)}`);
    console.log(`[ab] results: ${outPath}`);
    console.log(`[ab] report:  ${mdPath}`);
  } finally {
    if (server) await server.close();
  }
  // The target server or a child pipe may still hold handles; the results are already written.
  process.exit(0);
}

main().catch((error: unknown) => {
  console.error(`[ab] 失败：${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof Error && error.stack) console.error(error.stack);
  process.exit(1);
});
