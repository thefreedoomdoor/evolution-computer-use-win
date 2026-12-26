/**
 * 子会话 helper 投递器：命名管道 hello 握手 + 三级提权回退。
 *
 * 契约见 docs/design/session-container-architecture.md §3.3 与
 * docs/design/session-container-delegation-plan.md W2-B。真机经验：
 * - 命名管道必须是 medium IL 的 Node 进程建的；High IL 的管道会拒绝 medium IL 的 helper。
 * - 每级投递最终都是让 helper 自己来连这条管道（hello = 24 字节 key 的十六进制）。
 * - 提权梯次：CreateProcessAsUserW -> 一次性 SYSTEM 计划任务 -> 临时 LocalSystem 服务。
 * - 禁止 CreateProcessWithTokenW（它忽略 SessionId）。
 */

import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { errorText } from '../shared/faults.ts';

export const SESSION_LAUNCH_SCRIPT = fileURLToPath(new URL('../../scripts/child-session-launch.ps1', import.meta.url));
export const SESSION_PIPE_PREFIX = 'evolution-cu-session-';
export const SESSION_HELLO_KEY_BYTES = 24;
export const SESSION_HELLO_TIMEOUT_MS = 30_000;
export const SESSION_LAUNCH_TIMEOUT_MS = 120_000;

export const SESSION_LAUNCH_TIMEOUT_MESSAGE = '子会话 helper 投递超时：已关闭命名管道并清理临时文件。';
export const SESSION_HELLO_TIMEOUT_MESSAGE = '子会话 helper 没有在规定时间内连上命名管道：已关闭管道并清理临时文件。';
export const SESSION_UAC_CANCELLED_MESSAGE = '用户取消了管理员权限确认（UAC 已取消），没有启动子会话 helper。';
export const SESSION_LAUNCH_FAILED_MESSAGE = '子会话 helper 投递失败。';

export type SessionLaunchTier = 'direct' | 'task' | 'service' | 'unelevated';

export interface SessionLaunchAttempt {
  tier: SessionLaunchTier;
  ok: boolean;
  elevated: boolean;
  pid: number;
  errorCode: number;
  message: string;
}

export interface SessionLaunchResult {
  ok: boolean;
  tier: SessionLaunchTier | null;
  elevated: boolean;
  pid: number;
  errorCode: number;
  message: string;
  attempts: SessionLaunchAttempt[];
  uacCancelled: boolean;
}

const SESSION_LAUNCH_TIERS: readonly SessionLaunchTier[] = ['direct', 'task', 'service', 'unelevated'];

function toTier(value: unknown): SessionLaunchTier | null {
  if (typeof value !== 'string') return null;
  return (SESSION_LAUNCH_TIERS as readonly string[]).includes(value) ? (value as SessionLaunchTier) : null;
}

function toAttempt(value: unknown): SessionLaunchAttempt | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const tier = toTier(record.tier);
  if (tier === null || typeof record.ok !== 'boolean') return null;
  return {
    tier,
    ok: record.ok,
    elevated: record.elevated === true,
    pid: typeof record.pid === 'number' ? record.pid : 0,
    errorCode: typeof record.errorCode === 'number' ? record.errorCode : 0,
    message: typeof record.message === 'string' ? record.message : '',
  };
}

/**
 * 解析 scripts/child-session-launch.ps1 的输出：从最后一行往上找第一条带布尔 ok 的 JSON。
 * 脚本的 stdout 可能混着 PowerShell 的无害噪声，所以不能只 JSON.parse 整个 stdout。
 */
export function parseSessionLaunchResult(stdout: string): SessionLaunchResult | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (line.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.ok !== 'boolean') continue;
    const attempts: SessionLaunchAttempt[] = [];
    if (Array.isArray(record.attempts)) {
      for (const raw of record.attempts) {
        const parsed = toAttempt(raw);
        if (parsed !== null) attempts.push(parsed);
      }
    }
    return {
      ok: record.ok,
      tier: toTier(record.tier),
      elevated: record.elevated === true,
      pid: typeof record.pid === 'number' ? record.pid : 0,
      errorCode: typeof record.errorCode === 'number' ? record.errorCode : 0,
      message: typeof record.message === 'string' ? record.message : '',
      attempts,
      uacCancelled: record.uacCancelled === true || record.errorCode === 1223,
    };
  }
  return null;
}

/**
 * shouldKeepDirectLaunch 护栏：只有「确实拿到了提权令牌的直接启动」才能把管理员调用方留在
 * direct 级。管理员进程用未提权令牌启动自己会 740；低权 helper 抢先占掉单连接管道就全废了。
 *
 * - 直启失败 -> false（继续走回退）
 * - 直启成功且 elevated -> true
 * - 直启成功但未提权：调用方不是管理员 -> true；调用方是管理员 -> false（还得上提权梯次）
 */
export function shouldKeepDirectLaunch(directSuccess: boolean, directElevated: boolean, callerIsAdministrator: boolean): boolean {
  if (!directSuccess) return false;
  if (directElevated) return true;
  return !callerIsAdministrator;
}

/** 提权梯次的下一级：direct -> task -> service -> null。 */
export function nextSessionLaunchTier(failedTier: SessionLaunchTier | null): SessionLaunchTier | null {
  if (failedTier === null) return 'direct';
  if (failedTier === 'direct') return 'task';
  if (failedTier === 'task') return 'service';
  return null;
}

export function sessionLaunchFailureMessage(result: SessionLaunchResult): string {
  if (result.uacCancelled || result.errorCode === 1223) return SESSION_UAC_CANCELLED_MESSAGE;
  if (result.message.length > 0) return result.message;
  return SESSION_LAUNCH_FAILED_MESSAGE;
}

export interface SessionLaunchLink {
  write(text: string): void;
  end(): void;
  onClose(handler: () => void): void;
}

export interface SessionLaunchPipe {
  readonly pipeName: string;
  readonly helloKey: string;
  readonly path: string;
  waitForHello(timeoutMs?: number): Promise<SessionLaunchLink>;
  close(): void;
}

export interface SessionLaunchPipeOptions {
  pipeName?: string;
  helloKey?: string;
}

function linkFromSocket(socket: Socket): SessionLaunchLink {
  return {
    write: (text: string) => {
      socket.write(text);
    },
    end: () => {
      socket.destroy();
    },
    onClose: (handler: () => void) => {
      socket.on('close', handler);
    },
  };
}

/**
 * 在**当前（medium IL）进程**里建命名管道 \\.\pipe\evolution-cu-session-<rand>。
 * 只认第一条 JSON 行 hello === helloKey 的连接；任何别的连接（错误 key、乱写）立刻销毁，
 * 服务端继续等，直到正确 key 出现或超时。握手成功后 server.close()（单连接）。
 */
export function createSessionLaunchPipe(options: SessionLaunchPipeOptions = {}): SessionLaunchPipe {
  const pipeName = options.pipeName ?? SESSION_PIPE_PREFIX + randomBytes(16).toString('hex');
  const helloKey = options.helloKey ?? randomBytes(SESSION_HELLO_KEY_BYTES).toString('hex');
  const path = '\\\\.\\pipe\\' + pipeName;

  let closed = false;
  let settled = false;
  let timer: NodeJS.Timeout | null = null;
  let resolveHello: ((link: SessionLaunchLink) => void) | null = null;
  let rejectHello: ((error: Error) => void) | null = null;
  let pending: Promise<SessionLaunchLink> | null = null;

  const server: Server = createServer((socket: Socket) => {
    if (settled) {
      socket.destroy();
      return;
    }
    let proven = false;
    const lines = createInterface({ input: socket });
    lines.on('line', (line: string) => {
      if (proven || settled) return;
      let hello: unknown;
      try {
        hello = (JSON.parse(line) as { hello?: unknown }).hello;
      } catch {
        hello = undefined;
      }
      const expected = Buffer.from(helloKey, 'utf8');
      const actual = typeof hello === 'string' ? Buffer.from(hello, 'utf8') : Buffer.alloc(0);
      const valid = actual.length === expected.length && timingSafeEqual(actual, expected);
      if (!valid) {
        socket.destroy();
        return;
      }
      proven = true;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      server.close();
      resolveHello?.(linkFromSocket(socket));
    });
    socket.on('error', () => {
      /* close follows */
    });
  });

  server.on('error', (error: Error) => {
    if (!settled) {
      settled = true;
      if (timer !== null) clearTimeout(timer);
      rejectHello?.(new Error(errorText(error)));
    }
  });

  return {
    pipeName,
    helloKey,
    path,
    waitForHello(timeoutMs: number = SESSION_HELLO_TIMEOUT_MS): Promise<SessionLaunchLink> {
      if (pending !== null) return pending;
      pending = new Promise<SessionLaunchLink>((resolve, reject) => {
        resolveHello = resolve;
        rejectHello = reject;
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          server.close();
          reject(new Error(SESSION_HELLO_TIMEOUT_MESSAGE));
        }, timeoutMs);
        server.listen(path);
      });
      return pending;
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (timer !== null) clearTimeout(timer);
      if (!settled) {
        settled = true;
        rejectHello?.(new Error('子会话命名管道已关闭。'));
      }
      if (server.listening) server.close();
    },
  };
}

export interface SessionHelperRequest {
  sessionId: number;
  helperPath: string;
  workDir?: string;
  stageDir?: string;
  helloTimeoutMs?: number;
  timeoutMs?: number;
  helperArgs?: string[];
}

export interface SessionHelperDelivery {
  ok: boolean;
  tier: SessionLaunchTier | null;
  elevated: boolean;
  pid: number;
  errorCode: number;
  message: string;
  attempts: SessionLaunchAttempt[];
  hello: boolean;
  pipeName: string;
  helloKey: string;
  stageDir: string;
  link?: SessionLaunchLink;
}

export interface SessionLauncherRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface SessionLauncherDeps {
  runLauncher?: (args: string[], timeoutMs: number, helloKey: string) => Promise<SessionLauncherRun>;
  createPipe?: () => SessionLaunchPipe;
  makeStageDir?: () => string;
  removeStageDir?: (stageDir: string) => void;
}

/**
 * helloKey 不进命令行（命令行对同用户其它进程可见）：只传 -KeyStdin，key 走 stdin 第一行。
 */
export function buildSessionLaunchArgs(
  request: SessionHelperRequest,
  pipeName: string,
  stageDir: string,
): string[] {
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    SESSION_LAUNCH_SCRIPT,
    '-SessionId',
    String(request.sessionId),
    '-Pipe',
    pipeName,
    '-KeyStdin',
    '-HelperPath',
    request.helperPath,
    '-StageDir',
    stageDir,
    '-WaitSeconds',
    String(Math.max(1, Math.ceil((request.timeoutMs ?? SESSION_LAUNCH_TIMEOUT_MS) / 1000))),
  ];
  if (request.workDir !== undefined && request.workDir.length > 0) args.push('-WorkDir', request.workDir);
  if (request.helperArgs !== undefined && request.helperArgs.length > 0) {
    const quotedHelperArgs = request.helperArgs.map(arg => /[\s"]/.test(arg) || arg.length === 0 ? '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"' : arg);
    args.push('-HelperArgs', quotedHelperArgs.join(' '));
  }
  return args;
}

function defaultRunLauncher(args: string[], timeoutMs: number, helloKey: string): Promise<SessionLauncherRun> {
  return new Promise<SessionLauncherRun>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const child = spawn('powershell.exe', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const finish = (run: SessionLauncherRun) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(run);
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.stdin?.on('error', () => {
      /* launcher may exit before reading stdin */
    });
    child.stdin?.end(helloKey + '\n');
    child.on('error', (error: Error) => finish({ exitCode: null, stdout, stderr: stderr + errorText(error) }));
    child.on('close', (code: number | null) => finish({ exitCode: code, stdout, stderr }));
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      finish({ exitCode: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
  });
}

/**
 * 一次完整投递：建管道 -> 跑 child-session-launch.ps1 -> 等 hello。
 * 任何路径都 close 管道服务端并清掉 StageDir（成功时 link 仍然可用）。
 */
export async function deliverSessionHelper(
  request: SessionHelperRequest,
  deps: SessionLauncherDeps = {},
): Promise<SessionHelperDelivery> {
  const timeoutMs = request.timeoutMs ?? SESSION_LAUNCH_TIMEOUT_MS;
  const helloTimeoutMs = request.helloTimeoutMs ?? SESSION_HELLO_TIMEOUT_MS;
  const createPipe = deps.createPipe ?? (() => createSessionLaunchPipe());
  const runLauncher = deps.runLauncher ?? defaultRunLauncher;
  const removeStageDir = deps.removeStageDir ?? ((dir: string) => rmSync(dir, { recursive: true, force: true }));
  const makeStageDir = deps.makeStageDir ?? (() => mkdtempSync(join(tmpdir(), 'ecusl-')));

  let stageDir = request.stageDir ?? '';
  let canCleanStage = false;
  let pipe: SessionLaunchPipe | null = null;

  const fail = (message: string, extra: Partial<SessionHelperDelivery> = {}): SessionHelperDelivery => ({
    ok: false,
    tier: null,
    elevated: false,
    pid: 0,
    errorCode: 0,
    message,
    attempts: [],
    hello: false,
    pipeName: pipe?.pipeName ?? '',
    helloKey: pipe?.helloKey ?? '',
    stageDir,
    ...extra,
  });

  try {
    if (!Number.isInteger(request.sessionId) || request.sessionId <= 0) {
      return fail('子会话 ID 无效：' + String(request.sessionId));
    }
    if (typeof request.helperPath !== 'string' || request.helperPath.length === 0) {
      return fail('子会话 helper 路径为空。');
    }
    if (stageDir.length === 0) stageDir = makeStageDir();
    if (/\s/.test(stageDir)) return fail('StageDir 不能含空白字符：' + stageDir);
    canCleanStage = true;

    pipe = createPipe();
    const helloPromise = pipe.waitForHello(helloTimeoutMs);
    helloPromise.catch(() => {
      /* handled at await below */
    });

    const args = buildSessionLaunchArgs(request, pipe.pipeName, stageDir);

    let raceTimer: NodeJS.Timeout | undefined;
    const raced = await Promise.race([
      runLauncher(args, timeoutMs, pipe.helloKey).then((value) => ({ kind: 'run' as const, value })),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        raceTimer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs + 500);
        raceTimer.unref?.();
      }),
    ]).finally(() => { if (raceTimer !== undefined) clearTimeout(raceTimer); });
    if (raced.kind === 'timeout') return fail(SESSION_LAUNCH_TIMEOUT_MESSAGE);
    const run = raced.value;
    if (run.timedOut === true) return fail(SESSION_LAUNCH_TIMEOUT_MESSAGE);

    const parsed = parseSessionLaunchResult(run.stdout);
    if (parsed === null) {
      const detail = run.stderr.trim().length > 0 ? run.stderr.trim() : '脚本没有返回 JSON 结果';
      return fail(SESSION_LAUNCH_FAILED_MESSAGE + '（退出码 ' + String(run.exitCode) + '）：' + detail);
    }
    if (!parsed.ok) {
      return fail(sessionLaunchFailureMessage(parsed), {
        tier: parsed.tier,
        elevated: parsed.elevated,
        pid: parsed.pid,
        errorCode: parsed.errorCode,
        attempts: parsed.attempts,
      });
    }

    let link: SessionLaunchLink;
    try {
      link = await helloPromise;
    } catch {
      return fail(SESSION_HELLO_TIMEOUT_MESSAGE, {
        tier: parsed.tier,
        elevated: parsed.elevated,
        pid: parsed.pid,
        errorCode: parsed.errorCode,
        attempts: parsed.attempts,
      });
    }

    return {
      ok: true,
      tier: parsed.tier,
      elevated: parsed.elevated,
      pid: parsed.pid,
      errorCode: parsed.errorCode,
      message: parsed.message,
      attempts: parsed.attempts,
      hello: true,
      pipeName: pipe.pipeName,
      helloKey: pipe.helloKey,
      stageDir,
      link,
    };
  } catch (error) {
    return fail(SESSION_LAUNCH_FAILED_MESSAGE + '：' + errorText(error));
  } finally {
    if (pipe !== null) pipe.close();
    if (canCleanStage && stageDir.length > 0) removeStageDir(stageDir);
  }
}

export interface ElevatedLaunchLadderOps {
  direct: () => Promise<SessionLaunchAttempt>;
  task: () => Promise<SessionLaunchAttempt>;
  service: () => Promise<SessionLaunchAttempt>;
  unelevated: () => Promise<SessionLaunchAttempt>;
}

function acceptedLadderResult(attempt: SessionLaunchAttempt, attempts: SessionLaunchAttempt[]): SessionLaunchResult {
  return {
    ok: true,
    tier: attempt.tier,
    elevated: attempt.elevated,
    pid: attempt.pid,
    errorCode: attempt.errorCode,
    message: attempt.message,
    attempts,
    uacCancelled: false,
  };
}

/**
 * 提权梯次（与 child-session-launch.ps1 里 -StagedJob 的梯次同一套）：
 * direct（仅提权令牌可用）-> task -> service -> 最后允许一次未提权 direct。
 * 供单测证明 "task 失败自动走 service 回退" 与 shouldKeepDirectLaunch 护栏。
 */
export async function runElevatedLaunchLadder(ops: ElevatedLaunchLadderOps): Promise<SessionLaunchResult> {
  const attempts: SessionLaunchAttempt[] = [];
  const direct = await ops.direct();
  attempts.push(direct);
  if (shouldKeepDirectLaunch(direct.ok, direct.elevated, true)) return acceptedLadderResult(direct, attempts);

  const task = await ops.task();
  attempts.push(task);
  if (task.ok) return acceptedLadderResult(task, attempts);

  const service = await ops.service();
  attempts.push(service);
  if (service.ok) return acceptedLadderResult(service, attempts);

  const unelevated = await ops.unelevated();
  attempts.push(unelevated);
  if (unelevated.ok) return acceptedLadderResult(unelevated, attempts);

  const last = attempts[attempts.length - 1];
  return {
    ok: false,
    tier: null,
    elevated: false,
    pid: 0,
    errorCode: last?.errorCode ?? 0,
    message: last?.message ?? SESSION_LAUNCH_FAILED_MESSAGE,
    attempts,
    uacCancelled: last?.errorCode === 1223,
  };
}
