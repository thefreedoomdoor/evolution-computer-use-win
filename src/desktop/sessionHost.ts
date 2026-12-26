/**
 * 本地回环 RDP 子会话宿主（W2-A）。
 *
 * 宿主进程脚本是 scripts/child-session-host.ps1：一个长驻 STA WinForms 进程，
 * 通过 AxHost 承载 MsTscAx，并把 IMsRdpExtendedSettings.ConnectToChildSession 打开。
 * Node 与它之间只走 stdin/stdout 的 JSON 行协议（v1），这里不碰 RDP COM。
 *
 * 凭据四级全部留在 PowerShell 宿主里（UseCurrentToken -> 凭据管理器 / DPAPI -> CredUI -> 用户取消），
 * 密码绝不进 Node 日志或 stdin。516 断连时自动抓 DescribeRdpServiceState 与
 * GetTermServiceProcessId 快照，用 isTermServiceRestart 判断 TermService 是否重启过；
 * 还负责超时、空闲休眠释放与宿主崩溃清理。
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { errorText } from '../shared/faults.ts';

export const SESSION_HOST_SCRIPT = fileURLToPath(new URL('../../scripts/child-session-host.ps1', import.meta.url));

export const SESSION_HOST_CONNECT_TIMEOUT_MS = 300_000;
export const SESSION_HOST_REQUEST_TIMEOUT_MS = 10_000;
export const SESSION_HOST_IDLE_TIMEOUT_MS = 0;
export const SESSION_HOST_DEFAULT_WIDTH = 1280;
export const SESSION_HOST_DEFAULT_HEIGHT = 800;
export const SESSION_HOST_SOCKET_CONNECT_FAILED_REASON = 516;

export const SESSION_HOST_CREDENTIAL_CANCELLED_MESSAGE = '已取消 Windows 凭据输入（CredUI），子会话没有连接。';
export const SESSION_HOST_CONNECT_TIMEOUT_MESSAGE = '等待子会话连接超时：子会话宿主没有在限定时间内就绪。';
export const SESSION_HOST_REQUEST_TIMEOUT_MESSAGE = '等待子会话宿主回应超时。';
export const SESSION_HOST_NOT_READY_MESSAGE = '子会话宿主当前没有连接：先调用 connect()。';
export const SESSION_HOST_DISPOSED_MESSAGE = '子会话宿主已经释放：请重新创建。';
export const SESSION_HOST_DIAGNOSIS_UNAVAILABLE = 'DescribeRdpServiceState 不可用：没有拿到诊断快照。';

export type SessionHostState =
  | 'idle'
  | 'connecting'
  | 'ready'
  | 'disconnected'
  | 'failed'
  | 'suspended'
  | 'disposed';

export type SessionHostCredentialLevel = 'none' | 'current-token' | 'credential-manager' | 'dpapi' | 'credential-ui';

export interface SessionHostDiagnosis {
  /** DescribeRdpServiceState() 返回的多行服务快照原文。 */
  serviceState: string;
  termServiceProcessIdAtConnect: number | null;
  termServiceProcessIdNow: number | null;
  termServiceRestarted: boolean;
  /** 诊断本身失败时的错误文本；serviceState 此时为空串。 */
  error?: string;
}

export interface SessionHostDisconnectInfo {
  reasonCode: number;
  message: string;
  /** reasonCode === 516 时异步补齐；其余 reason 为 null。 */
  diagnosis: SessionHostDiagnosis | null;
}

export interface SessionHostSnapshot {
  state: SessionHostState;
  childSessionId: number | null;
  credentialLevel: SessionHostCredentialLevel;
  previewVisible: boolean;
  termServiceProcessId: number | null;
  lastError: string | null;
  lastDisconnect: SessionHostDisconnectInfo | null;
  updatedAt: number;
}

export interface SessionHostConnectOptions {
  width?: number;
  height?: number;
  preview?: boolean;
  timeoutMs?: number;
}

export interface SessionHostConnectResult {
  childSessionId: number;
  credentialLevel: SessionHostCredentialLevel;
  termServiceProcessId: number | null;
  reused: boolean;
}

export interface SessionHostPreviewResult {
  visible: boolean;
}

export interface SessionHostDisconnectResult {
  disconnected: boolean;
}

export type SessionHostEvent =
  | { type: 'state'; snapshot: SessionHostSnapshot }
  | { type: 'disconnect'; snapshot: SessionHostSnapshot; disconnect: SessionHostDisconnectInfo }
  | { type: 'preview-hidden'; snapshot: SessionHostSnapshot };

export type SessionHostListener = (event: SessionHostEvent) => void;

export interface SessionHostChild {
  writeLine(line: string): void;
  onLine(listener: (line: string) => void): () => void;
  onExit(listener: (code: number | null) => void): () => void;
  /** 可选：宿主进程出错（spawn 失败、stdin 写入 EPIPE 等）时上报；返回退订函数。 */
  onError?(listener: (error: Error) => void): () => void;
  /** 可选：先关闭 stdin 让宿主有机会执行 finally（恢复证书信任、卸载钩子），超时后再强杀。 */
  shutdown?(): void;
  kill(): void;
}

export interface SessionHostDeps {
  spawnHost?: (scriptPath: string) => SessionHostChild;
  describeRdpServiceState?: () => string | Promise<string>;
  getTermServiceProcessId?: () => number | null | Promise<number | null>;
  now?: () => number;
  log?: (line: string) => void;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  scriptPath?: string;
}

export interface SessionHost {
  connect(options?: SessionHostConnectOptions): Promise<SessionHostConnectResult>;
  preview(visible: boolean): Promise<SessionHostPreviewResult>;
  status(): Promise<SessionHostSnapshot>;
  disconnect(): Promise<SessionHostDisconnectResult>;
  dispose(): void;
  getSnapshot(): SessionHostSnapshot;
  onEvent(listener: SessionHostListener): () => void;
}

export class SessionHostError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SessionHostError';
    this.code = code;
  }
}

export function sessionHostCrashedMessage(exitCode: number | null): string {
  return '子会话宿主进程意外退出（exitCode=' + String(exitCode) + '），连接已断开。';
}

export function sessionHostFailedMessage(error: unknown): string {
  return '子会话宿主进程出错：' + errorText(error) + '，连接已断开。';
}

/** 与 ok-manager 的 ChildSessionEnvironmentService.IsTermServiceRestart 同义。 */
export function isTermServiceRestart(processIdAtConnect: number | null, processIdNow: number | null): boolean {
  return (
    typeof processIdAtConnect === 'number' &&
    processIdAtConnect > 0 &&
    typeof processIdNow === 'number' &&
    processIdNow !== processIdAtConnect
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSessionHostState(value: unknown): value is SessionHostState {
  return (
    value === 'idle' || value === 'connecting' || value === 'ready' ||
    value === 'disconnected' || value === 'failed' || value === 'suspended' || value === 'disposed'
  );
}

function normalizeCredentialLevel(value: unknown): SessionHostCredentialLevel {
  return value === 'current-token' || value === 'credential-manager' || value === 'dpapi' || value === 'credential-ui'
    ? value
    : 'none';
}

function timeoutMessageFor(command: string): string {
  return command === 'connect' ? SESSION_HOST_CONNECT_TIMEOUT_MESSAGE : SESSION_HOST_REQUEST_TIMEOUT_MESSAGE;
}

function assertDimension(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1 || value > 10000) {
    throw new TypeError('connect 的 ' + label + ' 必须是 1 到 10000 的整数。');
  }
}

/** 宿主子进程的 spawn 实现；测试可注入假实现来覆盖 stdin/子进程错误路径。 */
export type SessionHostSpawnProcess = (
  command: string,
  args: readonly string[],
  options: { stdio: ['pipe', 'pipe', 'pipe']; windowsHide: boolean },
) => ChildProcessWithoutNullStreams;

export function spawnPowerShellHost(
  scriptPath: string,
  log: (line: string) => void,
  spawnProcess: SessionHostSpawnProcess = spawn as unknown as SessionHostSpawnProcess,
): SessionHostChild {
  const child = spawnProcess(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  const lineListeners = new Set<(line: string) => void>();
  const exitListeners = new Set<(code: number | null) => void>();
  const errorListeners = new Set<(error: Error) => void>();
  function notifyError(error: Error): void {
    for (const listener of [...errorListeners]) listener(error);
  }
  const reader = createInterface({ input: child.stdout });
  reader.on('line', (line: string) => {
    for (const listener of lineListeners) listener(line);
  });
  child.stderr.on('data', (chunk: Buffer | string) => {
    log('[child-session-host stderr] ' + String(chunk).trim());
  });
  child.stdin.on('error', (err: Error) => {
    log('[child-session-host stdin] ' + errorText(err));
    notifyError(err);
  });
  child.on('exit', (code: number | null) => {
    for (const listener of exitListeners) listener(code);
  });
  child.on('error', (err: Error) => {
    log('[child-session-host] ' + errorText(err));
    notifyError(err);
  });
  return {
    writeLine(line: string): void {
      child.stdin.write(line + '\n');
    },
    onLine(listener: (line: string) => void): () => void {
      lineListeners.add(listener);
      return () => { lineListeners.delete(listener); };
    },
    onExit(listener: (code: number | null) => void): () => void {
      exitListeners.add(listener);
      return () => { exitListeners.delete(listener); };
    },
    onError(listener: (error: Error) => void): () => void {
      errorListeners.add(listener);
      return () => { errorListeners.delete(listener); };
    },
    shutdown(): void {
      try { child.stdin.end(); } catch { /* ignore */ }
      if (child.exitCode !== null || child.signalCode !== null) return;
      const killer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, 800);
      killer.unref?.();
      child.once('exit', () => { clearTimeout(killer); });
    },
    kill(): void {
      try { child.kill(); } catch { /* already gone */ }
    },
  };
}

interface ScriptStatePayload {
  text: string;
  termServiceProcessId: number | null;
}

function readScriptState(scriptPath: string): Promise<ScriptStatePayload | null> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Action', 'describe'],
      { encoding: 'utf8', timeout: 20_000, windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolve(null);
          return;
        }
        try {
          const lines = String(stdout).trim().split(/\r?\n/).filter((line) => line.length > 0);
          if (lines.length === 0) {
            resolve(null);
            return;
          }
          const parsed: unknown = JSON.parse(lines[lines.length - 1] ?? '');
          if (!isRecord(parsed)) {
            resolve(null);
            return;
          }
          resolve({
            text: typeof parsed.text === 'string' ? parsed.text : '',
            termServiceProcessId: typeof parsed.termServiceProcessId === 'number' ? parsed.termServiceProcessId : null,
          });
        } catch {
          resolve(null);
        }
      },
    );
  });
}

interface PendingRequest {
  resolve: (message: Record<string, unknown>) => void;
  reject: (error: SessionHostError) => void;
  timer: ReturnType<typeof setTimeout>;
  command: string;
}

export function createSessionHost(deps: SessionHostDeps = {}): SessionHost {
  const scriptPath = deps.scriptPath ?? SESSION_HOST_SCRIPT;
  const log = deps.log ?? ((_line: string) => {});
  const now = deps.now ?? (() => Date.now());
  const connectTimeoutMs = deps.connectTimeoutMs ?? SESSION_HOST_CONNECT_TIMEOUT_MS;
  const requestTimeoutMs = deps.requestTimeoutMs ?? SESSION_HOST_REQUEST_TIMEOUT_MS;
  const idleTimeoutMs = deps.idleTimeoutMs ?? SESSION_HOST_IDLE_TIMEOUT_MS;
  const spawnHost = deps.spawnHost ?? ((path: string) => spawnPowerShellHost(path, log));

  const listeners = new Set<SessionHostListener>();
  const pending = new Map<number, PendingRequest>();
  const snapshot: SessionHostSnapshot = {
    state: 'idle',
    childSessionId: null,
    credentialLevel: 'none',
    previewVisible: false,
    termServiceProcessId: null,
    lastError: null,
    lastDisconnect: null,
    updatedAt: now(),
  };

  let host: SessionHostChild | null = null;
  let unbindLine: (() => void) | null = null;
  let unbindExit: (() => void) | null = null;
  let unbindError: (() => void) | null = null;
  let disposed = false;
  let requestCounter = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let connectInFlight: Promise<SessionHostConnectResult> | null = null;

  function getSnapshot(): SessionHostSnapshot {
    const disconnect = snapshot.lastDisconnect;
    return {
      ...snapshot,
      lastDisconnect: disconnect === null
        ? null
        : { ...disconnect, diagnosis: disconnect.diagnosis === null ? null : { ...disconnect.diagnosis } },
    };
  }

  function emit(event: SessionHostEvent): void {
    for (const listener of [...listeners]) {
      try { listener(event); } catch (error) { log('[sessionHost] listener 抛错：' + errorText(error)); }
    }
  }

  function publishState(nextState: SessionHostState): void {
    snapshot.state = nextState;
    snapshot.updatedAt = now();
    emit({ type: 'state', snapshot: getSnapshot() });
  }

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function touchIdle(): void {
    if (idleTimeoutMs <= 0) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (snapshot.state === 'ready') sleepIdle();
    }, idleTimeoutMs);
  }

  function stopHostProcess(child: SessionHostChild | null): void {
    if (child === null) return;
    try {
      if (typeof child.shutdown === 'function') child.shutdown();
      else child.kill();
    } catch { /* ignore */ }
  }

  function sleepIdle(): void {
    log('[sessionHost] 空闲超时，释放宿主进程。');
    const child = host;
    host = null;
    clearHostBindings();
    stopHostProcess(child);
    snapshot.childSessionId = null;
    snapshot.previewVisible = false;
    snapshot.credentialLevel = 'none';
    snapshot.termServiceProcessId = null;
    publishState('suspended');
  }

  function rejectAllPending(code: string, message: string): void {
    for (const [id, entry] of [...pending]) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new SessionHostError(code, message));
    }
  }

  function clearHostBindings(): void {
    if (unbindLine !== null) { unbindLine(); unbindLine = null; }
    if (unbindExit !== null) { unbindExit(); unbindExit = null; }
    if (unbindError !== null) { unbindError(); unbindError = null; }
  }

  function handleExit(exitCode: number | null, child: SessionHostChild): void {
    if (disposed || host !== child) return;
    host = null;
    clearHostBindings();
    clearIdleTimer();
    const message = sessionHostCrashedMessage(exitCode);
    snapshot.childSessionId = null;
    snapshot.previewVisible = false;
    snapshot.credentialLevel = 'none';
    snapshot.termServiceProcessId = null;
    snapshot.lastError = message;
    rejectAllPending('SESSION_HOST_CRASHED', message);
    publishState('failed');
  }

  function handleError(error: Error, child: SessionHostChild): void {
    if (disposed || host !== child) return;
    host = null;
    clearHostBindings();
    clearIdleTimer();
    const message = sessionHostFailedMessage(error);
    snapshot.childSessionId = null;
    snapshot.previewVisible = false;
    snapshot.credentialLevel = 'none';
    snapshot.termServiceProcessId = null;
    snapshot.lastError = message;
    rejectAllPending('SESSION_HOST_FAILED', message);
    publishState('failed');
    try { child.kill(); } catch { /* ignore */ }
  }

  function handleLine(raw: string): void {
    const text = raw.trim();
    if (text.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      log('[sessionHost] 丢弃无法解析的宿主行：' + errorText(error));
      return;
    }
    if (!isRecord(parsed)) {
      log('[sessionHost] 丢弃非对象宿主行。');
      return;
    }
    const id = typeof parsed.id === 'number' ? parsed.id : null;
    if (id !== null) {
      const entry = pending.get(id);
      if (entry === undefined) {
        log('[sessionHost] 丢弃未知 id 的宿主回应：' + String(id));
        return;
      }
      pending.delete(id);
      clearTimeout(entry.timer);
      if (parsed.ok === true) {
        entry.resolve(parsed);
      } else {
        const code = typeof parsed.errorCode === 'string' && parsed.errorCode.length > 0
          ? parsed.errorCode
          : 'SESSION_HOST_ERROR';
        const message = typeof parsed.message === 'string' && parsed.message.length > 0
          ? parsed.message
          : '子会话宿主返回了失败。';
        entry.reject(new SessionHostError(code, message));
      }
      return;
    }
    if (parsed.event === 'preview-hidden') {
      snapshot.previewVisible = false;
      snapshot.updatedAt = now();
      emit({ type: 'preview-hidden', snapshot: getSnapshot() });
      return;
    }
    if (parsed.event === 'disconnect') {
      handleDisconnectEvent(parsed);
      return;
    }
    log('[sessionHost] 未知宿主消息：' + JSON.stringify(parsed).slice(0, 200));
  }

  async function collectDiagnosis(): Promise<SessionHostDiagnosis> {
    const atConnect = snapshot.termServiceProcessId;
    try {
      const describe = deps.describeRdpServiceState ?? defaultDescribeRdpServiceState;
      const getPid = deps.getTermServiceProcessId ?? defaultGetTermServiceProcessId;
      const serviceState = String(await describe());
      const nowPid = await getPid();
      return {
        serviceState,
        termServiceProcessIdAtConnect: atConnect,
        termServiceProcessIdNow: nowPid,
        termServiceRestarted: isTermServiceRestart(atConnect, nowPid),
      };
    } catch (error) {
      return {
        serviceState: '',
        termServiceProcessIdAtConnect: atConnect,
        termServiceProcessIdNow: null,
        termServiceRestarted: false,
        error: errorText(error),
      };
    }
  }

  async function defaultDescribeRdpServiceState(): Promise<string> {
    const state = await readScriptState(scriptPath);
    return state === null ? SESSION_HOST_DIAGNOSIS_UNAVAILABLE : state.text;
  }

  async function defaultGetTermServiceProcessId(): Promise<number | null> {
    const state = await readScriptState(scriptPath);
    return state === null ? null : state.termServiceProcessId;
  }

  function handleDisconnectEvent(message: Record<string, unknown>): void {
    const reasonCode = typeof message.reasonCode === 'number' ? message.reasonCode : 0;
    const text = typeof message.message === 'string' && message.message.length > 0
      ? message.message
      : '子会话连接被意外断开。';
    clearIdleTimer();
    snapshot.childSessionId = null;
    snapshot.previewVisible = false;
    snapshot.credentialLevel = 'none';
    snapshot.updatedAt = now();
    const info: SessionHostDisconnectInfo = { reasonCode, message: text, diagnosis: null };
    snapshot.lastDisconnect = info;
    publishState('disconnected');
    if (reasonCode !== SESSION_HOST_SOCKET_CONNECT_FAILED_REASON) {
      emit({ type: 'disconnect', snapshot: getSnapshot(), disconnect: info });
      return;
    }
    void collectDiagnosis().then((diagnosis) => {
      info.diagnosis = diagnosis;
      snapshot.updatedAt = now();
      emit({ type: 'disconnect', snapshot: getSnapshot(), disconnect: info });
    });
  }

  function request(command: string, payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const child = host;
    if (child === null) {
      return Promise.reject(new SessionHostError('SESSION_HOST_NOT_STARTED', '子会话宿主还没有启动：先调用 connect()。'));
    }
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++requestCounter;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new SessionHostError('SESSION_HOST_TIMEOUT', timeoutMessageFor(command)));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, command });
      try {
        child.writeLine(JSON.stringify({ v: 1, id, command, ...payload }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new SessionHostError('SESSION_HOST_WRITE_FAILED', errorText(error)));
      }
    });
  }

  function ensureHost(): SessionHostChild {
    if (host !== null) return host;
    const child = spawnHost(scriptPath);
    host = child;
    unbindLine = child.onLine(handleLine);
    unbindExit = child.onExit((code: number | null) => handleExit(code, child));
    unbindError = child.onError === undefined ? null : child.onError((error: Error) => handleError(error, child));
    return child;
  }

  function validateConnectOptions(options: SessionHostConnectOptions): {
    width: number; height: number; preview: boolean; timeoutMs: number;
  } {
    const width = options.width ?? SESSION_HOST_DEFAULT_WIDTH;
    const height = options.height ?? SESSION_HOST_DEFAULT_HEIGHT;
    assertDimension(width, 'width');
    assertDimension(height, 'height');
    const preview = options.preview ?? false;
    if (typeof preview !== 'boolean') throw new TypeError('connect 的 preview 必须是布尔值。');
    const timeoutMs = options.timeoutMs ?? connectTimeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError('connect 的 timeoutMs 必须是正数。');
    }
    return { width, height, preview, timeoutMs };
  }

  async function doConnect(options: SessionHostConnectOptions): Promise<SessionHostConnectResult> {
    if (disposed) throw new SessionHostError('SESSION_HOST_DISPOSED', SESSION_HOST_DISPOSED_MESSAGE);
    const { width, height, preview, timeoutMs } = validateConnectOptions(options);
    ensureHost();
    snapshot.lastError = null;
    publishState('connecting');
    try {
      const response = await request('connect', { options: { width, height, preview } }, timeoutMs);
      const childSessionId = typeof response.childSessionId === 'number' ? response.childSessionId : -1;
      if (childSessionId <= 0) {
        throw new SessionHostError('SESSION_HOST_PROTOCOL', '子会话宿主的 connect 回应缺少有效的 childSessionId。');
      }
      const credentialLevel = normalizeCredentialLevel(response.credentialLevel);
      const termServiceProcessId = typeof response.termServiceProcessId === 'number'
        ? response.termServiceProcessId
        : null;
      snapshot.childSessionId = childSessionId;
      snapshot.credentialLevel = credentialLevel;
      snapshot.termServiceProcessId = termServiceProcessId;
      snapshot.previewVisible = typeof response.previewVisible === 'boolean' ? response.previewVisible : preview;
      snapshot.lastDisconnect = null;
      snapshot.lastError = null;
      publishState('ready');
      touchIdle();
      return { childSessionId, credentialLevel, termServiceProcessId, reused: response.reused === true };
    } catch (error) {
      if (disposed) throw error;
      const message = errorText(error);
      snapshot.lastError = message;
      snapshot.updatedAt = now();
      if (error instanceof SessionHostError && error.code === 'SESSION_HOST_TIMEOUT') {
        const stuck = host;
        host = null;
        clearHostBindings();
        stopHostProcess(stuck);
        publishState('failed');
      } else if (snapshot.state !== 'failed') {
        publishState('idle');
      }
      throw error;
    }
  }

  function connect(options: SessionHostConnectOptions = {}): Promise<SessionHostConnectResult> {
    if (disposed) return Promise.reject(new SessionHostError('SESSION_HOST_DISPOSED', SESSION_HOST_DISPOSED_MESSAGE));
    if (snapshot.state === 'ready' && snapshot.childSessionId !== null) {
      return Promise.resolve({
        childSessionId: snapshot.childSessionId,
        credentialLevel: snapshot.credentialLevel,
        termServiceProcessId: snapshot.termServiceProcessId,
        reused: true,
      });
    }
    if (connectInFlight !== null) return connectInFlight;
    connectInFlight = doConnect(options).finally(() => { connectInFlight = null; });
    return connectInFlight;
  }

  async function preview(visible: boolean): Promise<SessionHostPreviewResult> {
    if (disposed) throw new SessionHostError('SESSION_HOST_DISPOSED', SESSION_HOST_DISPOSED_MESSAGE);
    if (typeof visible !== 'boolean') throw new TypeError('preview 的 visible 必须是布尔值。');
    if (snapshot.state !== 'ready' || host === null) {
      throw new SessionHostError('SESSION_HOST_NOT_READY', SESSION_HOST_NOT_READY_MESSAGE);
    }
    const response = await request('preview', { visible }, requestTimeoutMs);
    const actual = typeof response.visible === 'boolean' ? response.visible : visible;
    snapshot.previewVisible = actual;
    snapshot.updatedAt = now();
    touchIdle();
    return { visible: actual };
  }

  async function status(): Promise<SessionHostSnapshot> {
    if (disposed) throw new SessionHostError('SESSION_HOST_DISPOSED', SESSION_HOST_DISPOSED_MESSAGE);
    if (host === null) return getSnapshot();
    const response = await request('status', {}, requestTimeoutMs);
    if (isSessionHostState(response.state)) snapshot.state = response.state;
    if (typeof response.childSessionId === 'number') snapshot.childSessionId = response.childSessionId;
    if (typeof response.previewVisible === 'boolean') snapshot.previewVisible = response.previewVisible;
    snapshot.credentialLevel = normalizeCredentialLevel(response.credentialLevel);
    if (typeof response.termServiceProcessId === 'number') snapshot.termServiceProcessId = response.termServiceProcessId;
    snapshot.updatedAt = now();
    touchIdle();
    return getSnapshot();
  }

  async function disconnect(): Promise<SessionHostDisconnectResult> {
    if (disposed) throw new SessionHostError('SESSION_HOST_DISPOSED', SESSION_HOST_DISPOSED_MESSAGE);
    if (host === null || snapshot.state !== 'ready') return { disconnected: false };
    await request('disconnect', {}, requestTimeoutMs);
    clearIdleTimer();
    snapshot.childSessionId = null;
    snapshot.previewVisible = false;
    snapshot.credentialLevel = 'none';
    snapshot.termServiceProcessId = null;
    snapshot.lastDisconnect = null;
    snapshot.lastError = null;
    publishState('disconnected');
    return { disconnected: true };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearIdleTimer();
    rejectAllPending('SESSION_HOST_DISPOSED', SESSION_HOST_DISPOSED_MESSAGE);
    clearHostBindings();
    const child = host;
    host = null;
    stopHostProcess(child);
    snapshot.childSessionId = null;
    snapshot.previewVisible = false;
    snapshot.credentialLevel = 'none';
    snapshot.termServiceProcessId = null;
    snapshot.updatedAt = now();
    publishState('disposed');
  }

  function onEvent(listener: SessionHostListener): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return { connect, preview, status, disconnect, dispose, getSnapshot, onEvent };
}
