import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { createHash, randomBytes } from 'node:crypto';
import { Faults, errorText, extractErrorCode } from './shared/faults.ts';
import { durableWrite } from './shared/files.ts';
import { createBrowser, type Browser } from './browser/browser.ts';
import { createProcedureLibrary } from './procedures/library.ts';
import { createJsonlSink, type MessageSink } from './procedures/messages.ts';
import { createRoutines } from './procedures/routines.ts';
import { buildSignalSnapshot, createSignalsGate, isChangeAction, mergeSignalOverrides, nextNoChangeCount, SIGNALS_FILE, THINKING_EFFORT_FILE, type SignalOverrides, type ThinkingSignalSnapshot } from './procedures/signals.ts';
import { computerTools } from './tools.ts';
import { taintTrackerFromEnv, type TaintTracker } from './procedures/taint.ts';
import { HandoffController } from './procedures/handoff.ts';
import type { ToolResult, ToolSpec } from './tool.ts';
import { createDesktop, windowsNamed, type Desktop } from './desktop/desktop.ts';
import { withDesktopLock } from './desktop/desktopLock.ts';
import { createDesktopDriver, HELPER_SCRIPT, type DesktopDriver } from './desktop/driver.ts';
import { createScreen, type Screen } from './desktop/screen.ts';
import { createExplicitConfirmAuthorizer, createL3Authorizer, type L3Authorizer, type L3Environment, type L3Target } from './desktop/l3.ts';
import type { DesktopMode } from './desktop/mode.ts';
import { createInbox } from './inbox/inbox.ts';
import { createAudit, type AuditSink } from './audit.ts';
import { readAppearance, writePipEnabled } from './appearance.ts';
import { matchAppPolicy, readAppPolicies, policiesFault, checkPolicyCeiling, type PolicyTarget } from './policies.ts';
import { loadIndex, resolveApp } from './apps/index.ts';
import { runInit, hasInitReport, indexMissing, type InitOptions, type InitReport, type InitSessionEnvCheck } from './init.ts';
import { probeSessionEnv, type SessionEnvReport } from './desktop/sessionEnv.ts';
import { createSessionHost, SESSION_HOST_DEFAULT_HEIGHT, SESSION_HOST_DEFAULT_WIDTH, type SessionHost } from './desktop/sessionHost.ts';
import { createSessionDesktop, type SessionDesktop, type SessionHelper } from './desktop/session.ts';
import { createMainDesktopSign, type MainDesktopSign } from './desktop/sessionBanner.ts';
import { deliverSessionHelper, type SessionHelperDelivery, type SessionHelperRequest, type SessionLaunchLink, type SessionLaunchPipe } from './desktop/sessionLauncher.ts';
import {
  FRAME_BUFFER_DEFAULT_FPS,
  createFrameBufferBridgeBackend,
  createInMemorySessionPreviewBackend,
  createSessionPreviewController,
  resolveCurrentUserSid,
  validateFrameBufferUserSid,
  validateSessionPreviewFps,
  type FrameBufferFps,
  type SessionPreviewBackend,
  type SessionPreviewController,
} from './desktop/sessionPreview.ts';
import { createSessionTracker, enumerateWindowsOtherSessions, logoffWindowsSession, type EnumerateOtherSessions, type LogoffSession, type SessionTracker } from './desktop/sessionTracker.ts';
import { startSessionControlServer, type SessionControlServer } from './desktop/sessionControl.ts';
import { beginSessionStartupGuard, enumerateAutostartEntries, planSessionStartupGuard, type StartupGuardDeps, type SessionStartupGuardPlan } from './desktop/sessionStartupGuard.ts';

/** A helper as the module uses it; only foreground mode's is started ahead of use. */
type Hands = Pick<DesktopDriver, 'call' | 'running' | 'stop'> & Partial<Pick<DesktopDriver, 'start'>>;
type Inbox = { status(): { waiting: string[] }; stop(): void };

type ReadableSessionLink = SessionLaunchLink & { onLine(handler: (line: string) => void): () => void };

/**
 * 接线用的命名管道：协议与 createSessionLaunchPipe 相同，只多给 SessionHelper 一个读应答的入口。
 * close() 只收拾握手前的连接；握手成功交出去的 link 由调用方持有（link.end() 关），
 * 否则 deliverSessionHelper 的 finally 会把刚交到手里的连接一起销毁。
 */
export function createReadableSessionPipe(): SessionLaunchPipe {
  const pipeName = 'evolution-cu-session-' + randomBytes(16).toString('hex');
  const helloKey = randomBytes(24).toString('hex');
  const path = '\\\\.\\pipe\\' + pipeName;
  let settled = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveHello: ((link: SessionLaunchLink) => void) | null = null;
  let rejectHello: ((error: Error) => void) | null = null;
  let pending: Promise<SessionLaunchLink> | null = null;
  const handlers: ((line: string) => void)[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket: Socket) => {
    if (settled) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on('close', () => { sockets.delete(socket); });
    let proven = false;
    const lines = createInterface({ input: socket });
    lines.on('line', (line: string) => {
      if (!proven) {
        let hello: unknown;
        try { hello = (JSON.parse(line) as { hello?: unknown }).hello; } catch { hello = undefined; }
        if (hello !== helloKey) { socket.destroy(); return; }
        proven = true; settled = true;
        if (timer !== null) clearTimeout(timer);
        sockets.delete(socket);
        server.close();
        const link: ReadableSessionLink = {
          write: (text: string) => { socket.write(text); },
          end: () => { socket.destroy(); },
          onClose: (handler: () => void) => { socket.on('close', handler); },
          onLine: (handler: (line: string) => void) => { handlers.push(handler); return () => { const index = handlers.indexOf(handler); if (index >= 0) handlers.splice(index, 1); }; },
        };
        resolveHello?.(link);
        return;
      }
      for (const handler of [...handlers]) handler(line);
    });
    socket.on('error', () => { /* close follows */ });
  });
  server.on('error', (error: Error) => { if (!settled) { settled = true; if (timer !== null) clearTimeout(timer); rejectHello?.(error); } });
  return {
    pipeName, helloKey, path,
    waitForHello(timeoutMs = 30000) {
      if (pending) return pending;
      pending = new Promise<SessionLaunchLink>((resolve, reject) => {
        resolveHello = resolve; rejectHello = reject;
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
            sockets.clear();
            reject(new Error('子会话 helper 没有在规定时间内连上命名管道：已关闭管道并清理临时文件。'));
            try { server.close(); } catch { /* ignore */ }
          }
        }, timeoutMs);
        timer.unref?.();
        server.listen(path);
      });
      return pending;
    },
    close() {
      if (closed) return;
      closed = true;
      if (timer !== null) clearTimeout(timer);
      if (!settled) {
        settled = true;
        rejectHello?.(new Error('子会话命名管道已关闭。'));
      }
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
      try { server.close(); } catch { /* ignore */ }
    },
  };
}

/** win32.ps1 -Pipe 说一行一个 JSON：请求 {id,op,args}，应答 {id,data} 或 {id,error}。 */
function sessionHelperFromLink(link: ReadableSessionLink): SessionHelper {
  let next = 0;
  let closed = false;
  const pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const failAll = (error: Error) => {
    for (const [id, waiting] of pending) {
      pending.delete(id);
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
  };
  link.onClose?.(() => {
    closed = true;
    failAll(new Error('子会话 helper 管道已断开。'));
  });
  link.onLine(line => {
    let message: { id?: unknown; data?: unknown; error?: unknown };
    try { message = JSON.parse(line) as { id?: unknown; data?: unknown; error?: unknown }; } catch { return; }
    if (typeof message.id !== 'number') return;
    const waiting = pending.get(message.id); if (!waiting) return;
    pending.delete(message.id); clearTimeout(waiting.timer);
    if (message.error !== undefined && message.error !== null) waiting.reject(new Error(typeof message.error === 'string' ? message.error : JSON.stringify(message.error)));
    else waiting.resolve((message.data ?? {}) as Record<string, unknown>);
  });
  return {
    call(op: string, args: Record<string, unknown> = {}) {
      if (closed) return Promise.reject(new Error('子会话 helper 管道已断开。'));
      const id = ++next;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('子会话 helper 应答超时。')); }, 30000);
        pending.set(id, { resolve, reject, timer });
        try { link.write(JSON.stringify({ id, op, args }) + '\n'); }
        catch (error) { clearTimeout(timer); pending.delete(id); reject(error instanceof Error ? error : new Error(String(error))); }
      });
    },
    stop() { closed = true; failAll(new Error('子会话 helper 已停止。')); try { link.end(); } catch { /* ignore */ } },
  };
}

const DESKTOP_MODE_FILE = 'desktop-mode.json';

export interface ComputerUseOptions {
  /** Holds `procedures/` (what the agent learned), `browser/` (its browser profile, with logins) and `messages.jsonl`. */
  dataDir: string;
  /** Where audit files go. Defaults to `<dataDir>/audit`, unless EVOCU_AUDIT_DIR overrides it. */
  auditDir?: string;
  /** Overrides for the two folders, e.g. one procedures folder shared by several agents, each with a browser of its own. */
  proceduresDir?: string; profileDir?: string;
  /** Where procedures file the messages they read; `false` files nothing. Default: `<dataDir>/messages.jsonl`. */
  messages?: MessageSink | false;
  /** The name on the banner the user sees while the agent acts on their computer. */
  name?: string;
  /** The taskbar watch that comes with desktop control; `false` leaves it off. */
  inbox?: false | { timeZone?: string; ignore?: string[]; pollMs?: number; quietMs?: number };
  faults?: Faults;
  /** The tool list changed (desktop control turned on or off, foreground mode began or ended). */
  onToolsChanged?(): void;
  /** The user pressed stop on the banner; hosts that keep the stop across restarts persist it here. */
  onHalt?(): void;
  /** External stop-file check (e.g. cross-process desktop-stopped) used inside batch/procedure loops. */
  isStopped?(): boolean;
  /** 审计写不进去时说的话：审计绝不弄坏一次操作，所以它只能记日志（默认不打扰任何人）。 */
  log?(text: string): void;
  /** 会话污点跟踪（测试可注入）；默认由 EVOCU_TRUSTED_ORIGINS / EVOCU_PROCEDURE_TAINT 创建。 */
  taint?: TaintTracker;
  /** 人工盲接管控制器（测试可注入）；默认用数据目录文件跨进程等用户点继续。 */
  handoff?: HandoffController;
  // For tests and hosts that bring their own.
  browser?: Browser; platform?: NodeJS.Platform;
  desktopDriver?(events: (name: string, payload?: Record<string, unknown>) => void): Hands;
  foregroundDriver?(events: (name: string, payload?: Record<string, unknown>) => void): Hands;
  /** L3 authorization gate; production defaults to sound + non-activating prompt + restore; custom drivers may inject their own. */
  l3?: L3Authorizer;
  inboxHelper?(): Hands;
  /** 仅供测试注入：默认 probeSessionEnv（只读）。 */
  sessionEnvProbe?: () => Promise<SessionEnvReport>;
  /** 仅供测试注入：默认 createSessionHost({})。 */
  sessionHost?: SessionHost;
  /** 仅供测试注入：默认 deliverSessionHelper（经可读命名管道）。 */
  sessionDeliver?: (request: SessionHelperRequest) => Promise<SessionHelperDelivery>;
  /** 仅供测试注入：默认 <dataDir>/owned-child-sessions.json。 */
  sessionTracker?: SessionTracker;
  sessionEnumerate?: EnumerateOtherSessions;
  sessionLogoff?: LogoffSession;
  /** 仅供测试注入：覆盖共享内存帧缓冲预览后端与用户 SID。 */
  sessionPreviewBackend?: SessionPreviewBackend;
  sessionUserSid?: string;
  /** 子会话闲置多久自动清理（毫秒）；默认 5 分钟。 */
  sessionIdleMs?: number;
  /** 仅供测试注入：子会话登录时的启动项看护（只读枚举 + 在子会话内清理启动项进程；绝不改开机自启设置）。 */
  sessionAutostartDeps?: StartupGuardDeps;
  /** 仅供测试注入：子会话存续期间画在主桌面上的横幅；默认走主桌面的辅助进程。 */
  sessionSign?: MainDesktopSign;
  /** 仅供测试注入：操作专用浏览器（page_*）时画在主桌面顶部的胶囊横幅；默认在真实 Windows + 非注入浏览器下复用主桌面辅助进程。 */
  browserSign?: (show: boolean, app?: string) => Promise<void>;
}

/** The mailbox keeps at most this many unread inbox words; older ones give way. */
const MAILBOX = 20;

/**
 * Self-evolving computer use, for any agent host. The plugin knows no platform: it gives the agent a browser of its
 * own and page primitives; what the agent learns with them lives in `procedures/`, found again by `computer_use` and
 * replayed by `procedure_run`, repaired by the agent when a site changes. With the user's switch it also uses their
 * computer, through a Windows helper in a child process: in the background, or, while the user keeps foreground mode
 * on, with the real mouse and keyboard through a helper they approved as administrator. While that switch is on, the
 * inbox watches the taskbar too, with a helper of its own.
 */
export function createComputerUse(options: ComputerUseOptions) {
  const faults = options.faults ?? new Faults();
  const taint = options.taint ?? taintTrackerFromEnv();
  // handoff 激活时进入隐私态：隐藏浮窗、暂停会话空闲清理与审计截图；所有工具（除 computer_use）在 call() 里被拦下。
  const handoff = options.handoff ?? new HandoffController({
    dataDir: options.dataDir,
    onPrivacy: active => { if (active) { setOverlayActive(false); clearSessionIdle(); } },
  });
  /** v0.9 思考强度信号：宿主模块读 <dataDir>/thinking-signals.json；只有 enabled（非 follow-host）才对写盘/指纹做任何事。 */
  const signalsFile = join(options.dataDir, SIGNALS_FILE);
  const signalsGate = createSignalsGate({ file: join(options.dataDir, THINKING_EFFORT_FILE) });
  /** 本次 call 的补充信号（outward/handoffResumed/repair/anchorMiss）：用 AsyncLocalStorage 隔离，并发调用各自 await 不串。 */
  const callSignals = new AsyncLocalStorage<SignalOverrides>();
  let consecutiveNoChange = 0;
  /** 用户点「继续」后的一次性标志：下一次 call 结束写入快照时带上 handoffResumed，然后清除。 */
  let handoffResumedPending = false;
  const library = createProcedureLibrary(options.proceduresDir ?? join(options.dataDir, 'procedures'), { faults });
  const browser = options.browser ?? createBrowser({ dataDir: options.dataDir, profileDir: options.profileDir ?? join(options.dataDir, 'browser'), faults });
  const messages = options.messages === false ? undefined : options.messages ?? createJsonlSink(join(options.dataDir, 'messages.jsonl'));
  const routines = createRoutines({ library, browser });
  const companion = () => options.name?.trim() || 'DSH';
  /** 审计：桌面每一步（turns 里记）和工具调用（call 里记）都写进同一个目录，给用户的审计窗口读。 */
  const auditDir = options.auditDir ?? (process.env.EVOCU_AUDIT_DIR?.trim() ? undefined : join(options.dataDir, 'audit'));
  const audit = createAudit({ ...(auditDir ? { dir: auditDir } : {}), ...(options.log ? { log: options.log } : {}) });
  /** turns 只看 screenshots() 决定要不要把截图交过来；落不落盘由审计按 appearance 再判一次。 */
  const audited: AuditSink = { record: entry => audit.record(entry), screenshots: () => !handoff.active() && readAppearance().auditLog.screenshots };
  const l3: L3Authorizer = options.l3 ?? (options.foregroundDriver
    ? createExplicitConfirmAuthorizer({ audit: audited })
    : createL3Authorizer({
        dataDir: options.dataDir,
        audit: audited,
        secureDesktop: async () => {
          const driver = desktopUse?.foreground?.driver ?? desktopUse?.driver;
          if (!driver) return false;
          try {
            const data = await driver.call('windows');
            const fg = Number(data.foreground ?? 0);
            const hit = ((data.windows ?? []) as Array<Record<string, unknown>>).find(w => Number(w.hwnd) === fg);
            const exe = String(hit?.exe ?? '').toLowerCase();
            return ['logonui.exe', 'consent.exe', 'winlogon.exe', 'lockapp.exe'].includes(exe);
          } catch { return true; }
        },
        captureState: async () => {
          const driver = desktopUse?.foreground?.driver ?? desktopUse?.driver;
          if (!driver) return {} as L3Environment;
          return await driver.call('envstate') as L3Environment;
        },
        restoreState: async (state: L3Environment) => {
          const driver = desktopUse?.foreground?.driver ?? desktopUse?.driver;
          if (!driver) return {};
          return await driver.call('restorestate', { state });
        },
      }));
  /** Said with the agent's next result: the user stopped it between steps. */
  const notices: string[] = [];
  /** Inbox words not read yet, and whether the agent has been told there are some. */
  const mailbox: string[] = [];
  let mailHinted = false;
  let desktopUse: { driver: Hands; desktop: Desktop; inbox?: Inbox; foreground?: { driver: Hands; screen: Screen } } | undefined;
  /** 用户自己选了前台模式没有：按应用策略借来的管理员助手不算。 */
  let userForeground = false;
  /** 上一次 open 把 agent 放到哪个模式上；同一个程序后来的动作跟着它走。 */
  let activeMode: Exclude<DesktopMode, 'off'> | undefined;
  /** 借来的模式属于哪个程序：换到别的程序时它不再管用。 */
  let activeFor: string | undefined;
  let cached: { revision: string; tools: ToolSpec[] } | undefined;
  /** 最近一次 init/autoInit 报告里的子会话环境检查：未就绪就挂成 fault，computer_use 的健康报告会汇总。 */
  let sessionEnvCheck: InitSessionEnvCheck | undefined;
  type SessionUse = {
    host: SessionHost;
    helper: SessionHelper;
    desktop: SessionDesktop;
    tracker: SessionTracker;
    preview: SessionPreviewController;
    unbindHostEvent?: () => void;
    sessionId: number;
    /** 用户明确选择的 session 模式：一直保持到用户切换/一键停下，空闲不回收；按应用策略借来的才算空闲可回收。 */
    explicit: boolean;
    /** 只为设置页预览临时拉起的子会话：关闭预览时一并停止，不动常驻会话。 */
    previewOnly: boolean;
    /** 预览打开代次：每次请求打开预览就递增（不等宿主回应）：关闭预览排队的停止只在代次没变时才停，避免误杀刚重开的预览。 */
    previewShown: number;
    idleTimer?: ReturnType<typeof setTimeout>;
  };
  let sessionUse: SessionUse | undefined;
  /** 子会话登录后的启动项看护：只在子会话内清理被启动项拉起的进程，不写任何开机自启设置。 */
  let sessionStartupGuard: { stop: () => void } | undefined;
  function stopSessionStartupGuard(): void {
    const active = sessionStartupGuard;
    if (!active) return;
    sessionStartupGuard = undefined;
    try { active.stop(); } catch (error) { options.log?.(`停止子会话启动项看护失败：${errorText(error)}`); }
  }
  let sessionControlServer: SessionControlServer | undefined;
  /** 正在进行的 startSession：并发调用共用同一个 Promise，只 connect 一次。 */
  let sessionStarting: Promise<string | undefined> | undefined;
  /** 正在进行的启动的可变标志与中止状态：并发调用把 explicit/previewOnly 合并进来，停止请求把它标成中止。 */
  type SessionStartAttempt = {
    explicit: boolean;
    previewOnly: boolean;
    /** 被停止请求中止：不算启动失败，不写重试冷却。 */
    aborted: boolean;
    /** 启动中已经建好的宿主：停止时 dispose 它，让卡在 connect 的启动尽早返回。 */
    host?: SessionHost;
  };
  let sessionStartingAttempt: SessionStartAttempt | undefined;
  /** stopSession 每次调用都递增；startSession 用它判断等待期间是否已经被要求停止。 */
  let sessionEpoch = 0;
  /** 正在进行的停止流程：新启动必须等它彻底收尾，避免旧停止清理误伤新会话或收起新横幅。 */
  let sessionStopInProgress: Promise<void> | undefined;
  /** 最近一次子会话启动失败（时间 + 原因）。冷却期内 pick() 直接回这条原因，不再自动重试：
   *  否则启动失败后，Agent 的每一个工具步骤都会重新投递一次 helper，在桌面上弹出一次 UAC 窗口。 */
  let sessionStartFailure: { at: number; why: string } | undefined;
  const SESSION_START_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
  /** 请求停止：递增 epoch，并让正在进行的启动立刻中止（dispose 还卡在 connect 的宿主，别让停止报完还在等 300s）。 */
  function requestSessionStop(): void {
    sessionEpoch += 1;
    const attempt = sessionStartingAttempt;
    if (!attempt) return;
    attempt.aborted = true;
    const host = attempt.host;
    // 已经落地成 sessionUse 的宿主由 runStopSession 按顺序收尾；还没落地的先 dispose 解开 connect。
    if (host && sessionUse?.host !== host) { try { host.dispose(); } catch { /* ignore */ } }
  }

  const signFault = (text: string | undefined) => { if (text) faults.set('desktop-sign', text); else faults.clear('desktop-sign'); };
  const revision = () => `${desktopUse ? 'desktop' : ''}|${desktopUse?.foreground ? 'foreground' : ''}|${desktopUse?.inbox ? 'inbox' : ''}|${sessionUse && !sessionUse.previewOnly ? 'session' : ''}`;
  function changed(before: string): void { if (revision() !== before) options.onToolsChanged?.(); }
  function noteSessionEnvCheck(check: InitSessionEnvCheck | undefined): void {
    sessionEnvCheck = check;
    if (!check) return;
    if (check.ready) faults.clear('session-env');
    else faults.set('session-env', `子会话环境未就绪（${check.status}）：${check.summary}`);
  }

  function clearSessionIdle(): void {
    if (sessionUse?.idleTimer) { clearTimeout(sessionUse.idleTimer); delete sessionUse.idleTimer; }
  }
  function touchSession(): void {
    if (!sessionUse) return;
    clearSessionIdle();
    if (sessionUse.explicit) return;
    const delay = options.sessionIdleMs ?? 5 * 60 * 1000;
    if (delay <= 0) return;
    sessionUse.idleTimer = setTimeout(() => {
      const current = sessionUse;
      if (!current) return;
      // 用户正在看子会话预览时不等于空闲：续期，别把正在预览的宿主静默关掉。
      if (current.preview.getState().enabled) { touchSession(); return; }
      void stopSession('idle').catch(() => {});
    }, delay);
    const timer = sessionUse.idleTimer as { unref?: () => void };
    timer.unref?.();
  }
  /** 测试注入（假 host 或假投递）时不碰真实 Windows 会话；只有生产路径才用 WTS 默认实现。 */
  const sessionMocked = () => Boolean(options.sessionHost || options.sessionDeliver);
  const resolveSessionEnumerate = (): EnumerateOtherSessions => options.sessionEnumerate ?? (sessionMocked() ? () => [] : enumerateWindowsOtherSessions);
  const resolveSessionLogoff = (): LogoffSession => options.sessionLogoff ?? (sessionMocked() ? () => false : logoffWindowsSession);
  /** 启动项看护的参数：测试注入优先；假宿主下未注入就完全不碰真实进程枚举；生产路径用真 PowerShell。 */
  const autostartDeps = (): StartupGuardDeps | undefined => {
    if (options.sessionAutostartDeps) return options.sessionAutostartDeps;
    if (sessionMocked()) return undefined;
    return {};
  };
  /** 先 disconnect 再 dispose：任何失败/提前返回/停止分支都走这里，避免宿主泄漏。 */
  async function releaseSessionHost(host: SessionHost): Promise<void> {
    try { await host.disconnect(); } catch { /* ignore */ }
    try { host.dispose(); } catch { /* ignore */ }
  }
  /**
   * G4：子会话存续期间，主桌面上的横幅要说清「正在子会话中操作 <程序>」。
   * 测试注入优先；假宿主且没注入就什么都不做（绝不为此拉起真实辅助进程）；生产走主桌面的辅助进程，
   * 前后台模式已经开着就借它，否则懒建一个只用来画横幅的。
   */
  let sessionBannerShown = false;
  let sessionSignDriver: Hands | undefined;
  let sessionSigner: MainDesktopSign | undefined;
  const sessionSignHands = (): Hands => (sessionSignDriver ??= (options.desktopDriver?.(events) ?? createDesktopDriver({ faults, events })));
  const sessionSignerOf = (): MainDesktopSign => {
    if (options.sessionSign) return options.sessionSign;
    if (sessionMocked()) return async () => { /* 假宿主：没有真实主桌面可画 */ };
    return (sessionSigner ??= createMainDesktopSign({
      call: (op, args = {}) => (desktopUse?.driver ?? sessionSignHands()).call(op, args),
      signFault,
    }));
  };
  /** 显示/收起子会话横幅；显示过才会收，收也最多一次。提示失败只记 fault，绝不弄坏会话。 */
  async function signSessionBanner(show: boolean, app?: string, task?: string): Promise<void> {
    if (show) sessionBannerShown = true;
    try { await sessionSignerOf()(show, app, task); } catch { /* 提示失败不影响子会话 */ }
  }
  async function closeSessionBanner(): Promise<void> {
    if (sessionBannerShown) { sessionBannerShown = false; await signSessionBanner(false); }
    const banner = sessionSignDriver;
    sessionSignDriver = undefined;
    if (banner && banner !== desktopUse?.driver) { try { banner.stop(); } catch { /* ignore */ } }
  }
  /** 专用浏览器顶部胶囊横幅（DSH正在操作专用浏览器）：连续 page_* 期间常驻，空闲 8s 后自动收起；绝不抢焦点，不覆盖子会话横幅。 */
  const BROWSER_BANNER_IDLE_MS = 8_000;
  const BROWSER_BANNER_APP = '专用浏览器';
  let overlayActive = false;
  let overlayBannerShown = false;
  let browserBannerShown = false;
  let browserBannerInFlight = 0;
  let browserBannerTimer: ReturnType<typeof setTimeout> | undefined;
  let lastBannerApp: string | undefined;
  const browserSignEnabled = () => Boolean(options.browserSign) || ((options.platform ?? process.platform) === 'win32' && !options.browser && !sessionMocked());
  async function emitPlainBanner(show: boolean, app?: string): Promise<void> {
    if (!browserSignEnabled()) return;
    if (show && sessionBannerShown) return;
    try {
      if (options.browserSign) {
        await options.browserSign(show, show ? app : undefined);
      } else {
        await sessionSignerOf()(show, show ? app : undefined, undefined, 'plain');
      }
    } catch { /* 提示失败绝不影响浏览器操作 */ }
  }
  const emitBrowserBanner = (show: boolean) => emitPlainBanner(show, show ? BROWSER_BANNER_APP : undefined);
  function clearBrowserBannerTimer(): void {
    if (browserBannerTimer) { clearTimeout(browserBannerTimer); browserBannerTimer = undefined; }
  }
  async function beginBrowserBanner(): Promise<void> {
    browserBannerInFlight += 1;
    lastBannerApp = BROWSER_BANNER_APP;
    clearBrowserBannerTimer();
    if (!sessionBannerShown && browserSignEnabled()) {
      const needShow = !browserBannerShown;
      browserBannerShown = true;
      overlayBannerShown = false;
      if (needShow) await emitBrowserBanner(true);
    }
  }
  function finishBrowserBanner(): void {
    browserBannerInFlight = Math.max(0, browserBannerInFlight - 1);
    if (browserBannerInFlight > 0 || !browserBannerShown) return;
    clearBrowserBannerTimer();
    // 思考框/审计框仍显示时，顶部胶囊保持同步显示，不提前收起。
    if (overlayActive) return;
    browserBannerTimer = setTimeout(() => {
      browserBannerTimer = undefined;
      if (browserBannerInFlight > 0 || !browserBannerShown || overlayActive) return;
      browserBannerShown = false;
      if (!sessionBannerShown) void emitBrowserBanner(false);
    }, BROWSER_BANNER_IDLE_MS);
    browserBannerTimer.unref?.();
  }
  async function closeBrowserBanner(): Promise<void> {
    clearBrowserBannerTimer();
    const hadAny = browserBannerShown || overlayBannerShown;
    browserBannerShown = false;
    overlayBannerShown = false;
    if (hadAny && !sessionBannerShown) await emitBrowserBanner(false);
  }
  /** 与思考框/审计框（overlay.ts）同步胶囊显隐：三者同进退。 */
  function setOverlayActive(active: boolean): void {
    overlayActive = active;
    clearBrowserBannerTimer();
    if (active) {
      if (!sessionBannerShown && !browserBannerShown && !overlayBannerShown && browserSignEnabled()) {
        overlayBannerShown = true;
        void emitPlainBanner(true, lastBannerApp ?? '电脑');
      }
      return;
    }
    lastBannerApp = undefined;
    if (browserBannerInFlight > 0) return;
    const hadPlain = browserBannerShown || overlayBannerShown;
    browserBannerShown = false;
    overlayBannerShown = false;
    if (!sessionBannerShown) {
      if (hadPlain) void emitPlainBanner(false);
      else if (desktopUse && !desktopUse.desktop.halted()) {
        void desktopUse.driver.call('sign', { show: false }).catch(() => { /* best effort */ });
      }
    }
  }
  /** 退出、空闲、halt 或换模式：关控制桥、拆预览与事件、停 helper、断开并释放宿主，再清记录、注销本次子会话与孤儿记录。 */
  function stopSession(reason: 'idle' | 'exit' | 'halt' | 'switch' | 'ui' | 'preview'): Promise<void> {
    requestSessionStop();
    const previous = sessionStopInProgress;
    const work = (): Promise<void> => runStopSession(reason);
    const run = previous ? previous.catch(() => {}).then(work) : work();
    const tracked = run.finally(() => { if (sessionStopInProgress === tracked) sessionStopInProgress = undefined; });
    sessionStopInProgress = tracked;
    return tracked;
  }
  /** 先把当前响应写回再停：停止闸门立即生效，新启动必须等这次停止。 */
  function queueStopAfterCurrentTurn(reason: 'ui' | 'preview', onlyIf?: () => boolean): Promise<void> {
    requestSessionStop();
    const previous = sessionStopInProgress;
    const work = (): Promise<void> => (onlyIf && !onlyIf() ? Promise.resolve() : runStopSession(reason));
    const afterPrevious = previous ? previous.catch(() => {}) : Promise.resolve();
    const run = new Promise<void>((resolve) => { setImmediate(resolve); }).then(() => afterPrevious).then(work);
    const tracked = run.finally(() => { if (sessionStopInProgress === tracked) sessionStopInProgress = undefined; });
    sessionStopInProgress = tracked;
    return tracked;
  }
  async function runStopSession(reason: 'idle' | 'exit' | 'halt' | 'switch' | 'ui' | 'preview', waitForStarting = true): Promise<void> {
    // 启动还没落地时收到的停止：requestSessionStop 已经把它标成中止并 dispose 了卡在 connect 的宿主，
    // 这里等它彻底收尾（释放本地资源）再继续；若它恰好已经落地成会话，下面照常停掉。
    // 从启动自己的 catch 里直接收尾时（waitForStarting=false）不能等：那个启动正在等这次收尾。
    if (waitForStarting) {
      const starting = sessionStarting;
      if (starting) { try { await starting; } catch { /* ignore */ } }
    }
    const current = sessionUse;
    if (!current) { stopSessionStartupGuard(); return; }
    clearSessionIdle();
    sessionUse = undefined;
    stopSessionStartupGuard();
    const controlServer = sessionControlServer;
    sessionControlServer = undefined;
    if (controlServer) { try { await controlServer.close(); } catch { /* ignore */ } }
    try { current.unbindHostEvent?.(); } catch { /* ignore */ }
    try { current.preview.close(); } catch { /* ignore */ }
    try { current.desktop.reset(); } catch { /* ignore */ }
    try { await current.helper.stop?.(); } catch { /* ignore */ }
    try { await current.host.disconnect(); } catch { /* ignore */ }
    try { current.host.dispose(); } catch { /* ignore */ }
    try { current.tracker.clearSession(current.sessionId); } catch { /* ignore */ }
    const logoff = resolveSessionLogoff();
    const enumerate = resolveSessionEnumerate();
    try {
      if (logoff(current.sessionId) === true) options.log?.(`已注销本次子会话（${reason}）：${current.sessionId}`);
    } catch { /* ignore */ }
    try {
      const cleaned = current.tracker.cleanupOrphanedSessions(enumerate, logoff, current.sessionId);
      if (cleaned.length) options.log?.(`已清理孤儿子会话（${reason}）：${cleaned.join('、')}`);
    } catch { /* ignore */ }
    try { await closeSessionBanner(); } catch { /* ignore */ }
    // 一键停下后把实际模式写回，避免界面/工具还停在 session，再点同一模式又因为文件文本没变而不启动。
    if (reason === 'ui') { try { rememberDesktopMode(); } catch { /* ignore */ } }
    try { options.onToolsChanged?.(); } catch { /* ignore */ }
  }
  /** 设置页「一键停下」：先回包再停，避免关控制桥时把正在写的响应掐断。 */
  async function stopSessionFromUi(): Promise<{ ok: boolean; status: 'stopped' | 'not-running'; message: string }> {
    if (!sessionUse && !sessionStarting) return { ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' };
    void queueStopAfterCurrentTurn('ui').catch(() => {});
    return { ok: true, status: 'stopped', message: '已停止子会话。' };
  }
  /** 设置页预览开关：没有活动子会话时按需拉起临时预览会话；关闭预览时只停这次临时拉起的会话。 */
  async function previewSession(visible: boolean, fps?: number): Promise<Record<string, unknown>> {
    const parsedFps = fps === undefined ? undefined : validateSessionPreviewFps(fps);
    if (visible && parsedFps !== 0 && !sessionUse) {
      const why = await startSession(false, true);
      if (why) throw new Error(why);
    }
    const current = sessionUse;
    if (!current) return { visible: false, running: false };
    const reply = (hostResult: unknown, shown: boolean) => ({
      ...(hostResult && typeof hostResult === 'object' ? (hostResult as Record<string, unknown>) : {}),
      visible: shown,
      preview: current.preview.getState(),
      stats: current.preview.getStats(),
      running: sessionUse === current && !(current.previewOnly && !shown),
    });
    const stopPreviewOnly = (shownAt = current.previewShown): void => {
      if (!current.previewOnly) return;
      // 关闭预览排队的停止只在「还是同一个会话、仍是预览专用、预览没被重新打开」时才停：
      // 重开预览的请求一出现就递增 previewShown（在等宿主回应之前），旧排队停止不能把刚打开的预览误杀。
      void queueStopAfterCurrentTurn('preview', () => sessionUse === current && current.previewOnly && current.previewShown === shownAt).catch(() => {});
    };
    if (!visible || parsedFps === 0) {
      const shownAt = current.previewShown;
      if (parsedFps === 0) current.preview.setFps(0);
      else current.preview.disable();
      try {
        const hostResult = await current.host.preview(false);
        touchSession();
        return reply(hostResult, false);
      } finally {
        // host.preview(false) 抛错也要收尾：关预览失败的临时预览会话不该留着。
        stopPreviewOnly(shownAt);
      }
    }
    const currentFps = current.preview.getState().fps;
    const targetFps = (parsedFps ?? (currentFps === 0 ? FRAME_BUFFER_DEFAULT_FPS : currentFps)) as FrameBufferFps;
    // 先把代次换掉再等宿主：关闭预览排队的停止会在下一个事件循环回合跑，不能等宿主回应回来才换代。
    current.previewShown += 1;
    const hostResult = await current.host.preview(true);
    const effectiveVisible = !(hostResult && typeof hostResult === 'object' && (hostResult as { visible?: unknown }).visible === false);
    if (!effectiveVisible) {
      current.preview.disable();
      const result = reply(hostResult, false);
      stopPreviewOnly();
      return result;
    }
    try {
      if (current.preview.getState().enabled) current.preview.setFps(targetFps);
      else current.preview.enable(targetFps);
      await current.preview.whenReady?.();
    } catch (error) {
      try { current.preview.disable(); } catch { /* ignore */ }
      try { await current.host.preview(false); } catch { /* ignore */ }
      stopPreviewOnly();
      throw error;
    }
    touchSession();
    return reply(hostResult, current.preview.getState().enabled);
  }
  /** 打开子会话的入口：并发调用共用同一个 in-flight Promise，只 connect 一次；结果永不 reject。 */
  function startSession(explicit = false, previewOnly = false): Promise<string | undefined> {
    if (!windows()) return Promise.resolve('子会话模式只在 Windows 上可用。');
    if (sessionStopInProgress) return sessionStopInProgress.catch(() => {}).then(() => startSession(explicit, previewOnly));
    if (sessionUse) {
      // 借来的子会话被用户明确选成 session 模式后转为常驻并取消空闲回收；
      // 预览专用会话也会转正，之后关闭预览不再把用户刚选的 session 模式停掉。
      const before = revision();
      if (explicit) { sessionUse.explicit = true; sessionUse.previewOnly = false; clearSessionIdle(); }
      else if (sessionUse.previewOnly) { sessionUse.previewOnly = false; clearSessionIdle(); }
      // 转正后 revision() 变了、工具表要跟着变：通知宿主刷新（MCP 客户端才会重新拉工具列表）。
      changed(before);
      return Promise.resolve(undefined);
    }
    if (sessionStarting) {
      // 启动还在进行：把这次调用的标志合并进正在进行的启动，别让它按旧标志落地
      // （预览启动中切到 session 会丢 explicit，关预览就把显式会话停掉）。
      const attempt = sessionStartingAttempt;
      if (attempt) {
        if (explicit) { attempt.explicit = true; attempt.previewOnly = false; }
        else if (!previewOnly) attempt.previewOnly = false;
      }
      return sessionStarting;
    }
    if (!explicit && !previewOnly && sessionStartFailure && Date.now() - sessionStartFailure.at < SESSION_START_RETRY_COOLDOWN_MS) {
      return Promise.resolve(sessionStartFailure.why);
    }
    const attempt: SessionStartAttempt = { explicit, previewOnly, aborted: false };
    const run = doStartSession(attempt).catch((error: unknown) => errorText(error));
    const tracked: Promise<string | undefined> = run
      .then((why) => {
        // 被停止请求中止的启动不算失败：不写重试冷却，否则用户停掉后立刻再切 session 会被挡 5 分钟。
        if (!attempt.aborted) sessionStartFailure = why ? { at: Date.now(), why } : undefined;
        return why;
      })
      .finally(() => { if (sessionStarting === tracked) { sessionStarting = undefined; sessionStartingAttempt = undefined; } });
    sessionStarting = tracked;
    sessionStartingAttempt = attempt;
    return tracked;
  }
  /** 打开子会话：host.connect 拿 childSessionId → 投递 helper 并握手 → createSessionDesktop。 */
  async function doStartSession(attempt: SessionStartAttempt): Promise<string | undefined> {
    if (!windows()) return '子会话模式只在 Windows 上可用。';
    if (sessionUse) return undefined;
    const epoch = sessionEpoch;
    const aborted = () => attempt.aborted || sessionEpoch !== epoch;
    const ABORTED_MESSAGE = '子会话启动被中止：已经收到停止请求。';
    const startupGuardDeps = autostartDeps();
    let startupGuardPlan: SessionStartupGuardPlan | undefined;
    try { mkdirSync(options.dataDir, { recursive: true }); } catch { /* 让后面的投递报真实错误 */ }
    let host: SessionHost | undefined;
    let preview: SessionPreviewController | undefined;
    let unbindHostEvent: (() => void) | undefined;
    let helper: SessionHelper | undefined;
    let childSessionId: number | undefined;
    const releaseLocal = async (): Promise<void> => {
      stopSessionStartupGuard();
      try { unbindHostEvent?.(); } catch { /* ignore */ }
      try { preview?.close(); } catch { /* ignore */ }
      try { await helper?.stop?.(); } catch { /* ignore */ }
      if (host) await releaseSessionHost(host);
      // A session that was logged on but never handed over must not stay behind:
      // its explorer would keep the auto-start programs running (2026-12-22).
      if (childSessionId !== undefined) {
        const orphanId = childSessionId;
        childSessionId = undefined;
        try {
          if (resolveSessionLogoff()(orphanId) === true) options.log?.(`已注销未接管的子会话：${orphanId}`);
        } catch { /* ignore */ }
      }
    };
      try {
        if (startupGuardDeps) {
          try {
            startupGuardPlan = planSessionStartupGuard(enumerateAutostartEntries(startupGuardDeps));
            for (const warning of startupGuardPlan.warnings) options.log?.(warning);
          } catch (error) { options.log?.(`子会话启动项扫描失败：${errorText(error)}`); }
        }
        const activeHost = options.sessionHost ?? createSessionHost({});
        host = activeHost;
        attempt.host = activeHost;
        const connection = await activeHost.connect();
        childSessionId = connection.childSessionId;
      if (aborted()) { await releaseLocal(); return ABORTED_MESSAGE; }
      // The guard has to cover the whole logon settling phase, not just the moment
      // after helper delivery: explorer launches startup entries while delivery runs.
      if (startupGuardPlan && startupGuardDeps) {
        try { sessionStartupGuard = beginSessionStartupGuard(connection.childSessionId, startupGuardPlan, startupGuardDeps); }
        catch (error) { options.log?.(`子会话启动项看护没起来：${errorText(error)}`); }
      }
      const tracker = options.sessionTracker ?? createSessionTracker(join(options.dataDir, 'owned-child-sessions.json'));
      const request: SessionHelperRequest = { sessionId: connection.childSessionId, helperPath: HELPER_SCRIPT, workDir: options.dataDir };
      const delivery = options.sessionDeliver ? await options.sessionDeliver(request) : await deliverSessionHelper(request, { createPipe: createReadableSessionPipe });
      if (!delivery.ok || !delivery.link) { await releaseLocal(); return delivery.message || '子会话 helper 投递失败。'; }
      const link = delivery.link as ReadableSessionLink;
      if (typeof link.onLine !== 'function') { await releaseLocal(); return '子会话 helper 的管道读不了应答。'; }
      if (aborted()) { await releaseLocal(); return ABORTED_MESSAGE; }
      const linkedHelper = sessionHelperFromLink(link);
      helper = linkedHelper;
      const mockedSession = sessionMocked();
      const previewBackend = options.sessionPreviewBackend ?? (mockedSession ? createInMemorySessionPreviewBackend() : createFrameBufferBridgeBackend());
      const userSid = options.sessionUserSid
        ? validateFrameBufferUserSid(options.sessionUserSid)
        : (mockedSession ? 'S-1-5-21-0-0-0-1000' : await resolveCurrentUserSid());
      if (aborted()) { await releaseLocal(); return ABORTED_MESSAGE; }
      const controller = createSessionPreviewController({
        id: `session_${connection.childSessionId}_${process.pid}_${randomBytes(8).toString('hex')}`,
        width: SESSION_HOST_DEFAULT_WIDTH,
        height: SESSION_HOST_DEFAULT_HEIGHT,
        userSid,
        backend: previewBackend,
      });
      preview = controller;
      const activePreview = controller;
      const desktop = createSessionDesktop({
        helper: linkedHelper,
        sessionId: connection.childSessionId,
        audit: audited,
        sign: (show: boolean, app?: string, task?: string) => signSessionBanner(show, app, task),
        onFrame: (frame) => { activePreview.publishPng?.(frame.data, Date.now()); },
      });
      if (typeof activeHost.onEvent === 'function') {
        unbindHostEvent = activeHost.onEvent((event) => {
          if (sessionUse?.host !== activeHost) return;
          if (event.type === 'disconnect' || event.type === 'preview-hidden') {
            try { activePreview.disable(); } catch { /* ignore */ }
          }
          if (event.type === 'preview-hidden') {
            if (sessionUse.previewOnly) {
              // 只停这一次被隐藏的预览：排队期间用户重新打开预览（previewShown 变了）就不该再停。
              const shownAt = sessionUse.previewShown;
              void queueStopAfterCurrentTurn('preview', () => sessionUse?.host === activeHost && sessionUse.previewOnly && sessionUse.previewShown === shownAt).catch(() => {});
            } else {
              touchSession();
            }
          }
        });
      }
      if (aborted()) { await releaseLocal(); return ABORTED_MESSAGE; }
      tracker.recordSession(connection.childSessionId);
      const entry: SessionUse = { host: activeHost, helper: linkedHelper, desktop, tracker, preview: activePreview, unbindHostEvent, sessionId: connection.childSessionId, explicit: attempt.explicit, previewOnly: attempt.previewOnly, previewShown: 0 };
      sessionUse = entry;
      touchSession();
      let controlServer: SessionControlServer | undefined;
      try {
        controlServer = await startSessionControlServer({
          dataDir: options.dataDir,
          control: {
            preview: (visible: boolean, fps?: number) => previewSession(visible, fps),
            stop: () => stopSessionFromUi(),
          },
        });
      } catch (error) { options.log?.(`子会话控制桥没起来：${errorText(error)}`); }
      if (sessionEpoch !== epoch || sessionUse !== entry) {
        if (controlServer) { try { await controlServer.close(); } catch { /* ignore */ } }
        stopSessionStartupGuard();
        return ABORTED_MESSAGE;
      }
      if (controlServer) sessionControlServer = controlServer;
      // 子会话已经接好：只放工具表。横幅等第一个真正操作的动作由 turns 的 sign 点亮。
      options.onToolsChanged?.();
      return undefined;
    } catch (error) {
      if (sessionUse && sessionUse.host === host) {
        // 会话已经落地后才出错（或停止请求已经中止这次启动）：就地收尾。
        // 不能排队 stopSession：它会先等这次启动（sessionStarting），与本函数互相等待。
        try { await runStopSession('halt', false); } catch { /* ignore */ }
      } else {
        await releaseLocal();
        await closeSessionBanner();
      }
      return aborted() ? ABORTED_MESSAGE : errorText(error);
    }
  }

  function stopForeground(): void {
    activeMode = undefined; activeFor = undefined;
    l3.clearGrants();
    const foreground = desktopUse?.foreground;
    if (!foreground) return;
    foreground.screen.reset(); foreground.driver.stop();
    delete desktopUse!.foreground;
  }
  // What was recorded goes with the switch, like the window that was open.
  function stopDesktop(): void {
    userForeground = false; activeMode = undefined; activeFor = undefined;
    stopForeground(); desktopUse?.inbox?.stop(); desktopUse?.desktop.reset(); desktopUse?.driver.stop(); desktopUse = undefined;
    const banner = sessionSignDriver; sessionSignDriver = undefined;
    if (banner) { try { banner.stop(); } catch { /* ignore */ } }
    mailbox.length = 0; mailHinted = false; faults.clear('desktop-sign');
  }
  /** The user pressed stop. A step that was cut off says so itself; otherwise the agent hears it with its next result. */
  function halt(): void {
    const hadSession = Boolean(sessionUse);
    if (sessionUse) void stopSession('halt').catch(() => {});
    if (!desktopUse) {
      if (hadSession) options.onHalt?.();
      return;
    }
    const back = desktopUse.desktop.halt(), front = desktopUse.foreground?.screen.halt();
    options.onHalt?.();
    if (back.cut || front?.cut === true) return;
    const recording = back.recording || front?.recording === true;
    notices.push(`（用户刚才按了停下：在用户解除之前，不能再操作用户的电脑。${recording ? '正在录的那一段停在了按下的地方，录到的还能用 desktop review 看。' : ''}先问问用户。）`);
  }
  const events = (name: string, payload?: Record<string, unknown>) => {
    if (name === 'stop') halt();
    else if (name === 'pip' && typeof payload?.enabled === 'boolean') {
      try { writePipEnabled(payload.enabled); } catch (error) { options.log?.(`没能保存画中画开关状态：${errorText(error)}`); }
    }
  };
  /** Reuses an already-captured image for the PiP floating thumbnail when enabled (zero extra captures). */
  function pushPipFromResult(name: string, args: Record<string, unknown>, result: ToolResult): void {
    const pip = readAppearance().pip;
    if (!pip.enabled) return;
    const driver = desktopUse?.driver ?? sessionSignDriver;
    if (!driver) return;
    const img = result.images?.[0];
    if (!img?.data?.length) return;
    const hasClick = typeof args.x === 'number' && typeof args.y === 'number' && Number.isFinite(args.x) && Number.isFinite(args.y) && (name === 'desktop' || name === 'batch');
    void driver.call('pip', {
      enabled: pip.enabled,
      width: pip.width,
      height: pip.height,
      opacity: pip.opacity,
      position: pip.position,
      image: img.data.toString('base64'),
      ...(hasClick ? { clickX: Math.max(0, Math.min(1, Number(args.x) / 1024)), clickY: Math.max(0, Math.min(1, Number(args.y) / 1024)) } : {}),
    }).catch(() => { /* PiP is best-effort visualization */ });
  }
  const windows = () => (options.platform ?? process.platform) === 'win32';
  /** The taskbar is watched with a helper of its own, so a slow look never holds up a step the agent takes. */
  function startInbox(settings: Exclude<ComputerUseOptions['inbox'], false | undefined>): Inbox {
    const helper = options.inboxHelper?.() ?? createDesktopDriver({ faults, as: { fault: 'inbox-helper', name: '信箱的助手', stopped: '信箱停了' } });
    const inbox = createInbox({
      helper, faults, timeZone: settings.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      // Kept for the agent to read when it is free: words pushed into the middle of its work would pull it off its task.
      tell: async text => { mailbox.push(text); mailbox.splice(0, mailbox.length - MAILBOX); mailHinted = false; return true; },
      ignore: () => settings.ignore ?? [], ...(settings.pollMs === undefined ? {} : { pollMs: settings.pollMs }), ...(settings.quietMs === undefined ? {} : { quietMs: settings.quietMs }),
    });
    inbox.start();
    return { status: () => inbox.status(), stop: () => { inbox.stop(); helper.stop(); } };
  }
  function readMail(): string | undefined {
    if (!mailbox.length) return undefined;
    const text = mailbox.join('\n\n');
    mailbox.length = 0; mailHinted = false;
    return text;
  }
  const isHaltedNow = () =>
    desktopUse?.desktop.halted() === true ||
    desktopUse?.foreground?.screen.halted() === true ||
    sessionUse?.desktop.halted() === true ||
    options.isStopped?.() === true;

  /** In-process re-entrant depth counter for the cross-process desktop lock. */
  let desktopLockDepth = 0;
  let pageQueue: Promise<unknown> = Promise.resolve();
  function runPageSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = pageQueue.then(fn, fn);
    pageQueue = next.catch(() => {});
    return next;
  }
  async function withActionLock<T>(owner: string, mode: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (desktopLockDepth > 0) {
      desktopLockDepth += 1;
      try { return await fn(); }
      finally { desktopLockDepth -= 1; }
    }
    return withDesktopLock({ dataDir: options.dataDir, owner, ...(mode ? { mode } : {}) }, async () => {
      desktopLockDepth += 1;
      try { return await fn(); }
      finally { desktopLockDepth -= 1; }
    });
  }

  function tools(): ToolSpec[] {
    const current = revision();
    if (cached?.revision === current) return cached.tools;
    const list = computerTools({
      browser, library, ...(messages ? { messages } : {}), routines: () => routines(), health: () => faults.list(),
      taint, handoff,
      reportSignals: partial => { const store = callSignals.getStore(); if (store) mergeSignalOverrides(store, partial); },
      isHalted: isHaltedNow,
      withDesktopLock: fn => withActionLock('interactive', desktopMode(), fn),
      init: async input => {
        const report = await init(input);
        return `${report.ok ? '初始化完成，全部通过。' : '初始化完成，有失败项。'}\n报告：${report.reportMarkdown ?? report.reportJson ?? '（没有写报告）'}`;
      },
      mode: desktopMode, setMode: setDesktopMode, pick,
      ...(desktopUse ? { desktop: desktopUse.desktop } : sessionUse && !sessionUse.previewOnly ? { desktop: sessionUse.desktop as unknown as Pick<Desktop, 'act'> } : {}), ...(sessionUse && !sessionUse.previewOnly ? { session: sessionUse.desktop as unknown as Pick<Desktop, 'act'> } : {}), ...(desktopUse?.foreground ? { screen: desktopUse.foreground.screen } : {}),
      ...(desktopUse?.inbox ? { inbox: readMail } : {}),
    });
    cached = { revision: current, tools: list };
    return list;
  }
  /** What the agent should hear besides the result itself: a stop it missed, and that the inbox has something. */
  function asides(): string {
    const lines = notices.splice(0);
    if (mailbox.length && !mailHinted) { lines.push('（信箱有新动静，手头的事做完了用 inbox_read 看。）'); mailHinted = true; }
    return lines.length ? `\n${lines.join('\n')}` : '';
  }

  /** Which of the three states the user's computer is in now. */
  function desktopMode(): DesktopMode {
    if (sessionUse && !sessionUse.previewOnly) return 'session';
    if (!desktopUse) return 'off';
    // 按应用策略借来的管理员助手不算用户选了前台：全局模式始终是用户选的那个。
    return userForeground && desktopUse.foreground ? 'foreground' : 'background';
  }
  /** Desktop control, on or off; the helper itself starts only when the agent first acts. Returns why it could not, or nothing. */
  function setDesktop(on: boolean): string | undefined {
    const before = revision();
    if (!on) { stopDesktop(); faults.clear('desktop'); changed(before); return undefined; }
    if (desktopUse) return undefined;
    if (!windows()) { faults.set('desktop', '桌面控制目前只支持 Windows'); return '桌面控制目前只支持 Windows'; }
    const driver = options.desktopDriver?.(events) ?? createDesktopDriver({ faults, events });
    // 预热：打开桌面控制时就把 helper（PowerShell + Add-Type）启动并跑一次轻量调用，别等首个动作才付这秒级冷启动。
    // 测试注入的桌面助手不预热，免得打乱它们记录的调用序列。
    if (!options.desktopDriver) void driver.call('windows').catch(() => { /* 预热失败，首个动作再照常重试 */ });
    // The agent's own browser (CDP) opens the page behind everything else, so opening a URL never takes the user's focus.
    const desktop = createDesktop({
      driver, companion, signFault, audit: audited, desktopMode: () => desktopMode(), keepSign: () => overlayActive,
      // 软件位置表只在启动时才有，读不到就让 launch 回到开始菜单那条旧路。
      apps: { resolve: name => { try { const index = loadIndex(options.dataDir); return index ? resolveApp(name, index) : undefined; } catch { return undefined; } } },
      browse: url => browser.run(async page => {
        await page.open(url);
        const title = await page.evaluate('return document.title', {});
        return typeof title === 'string' && title ? title : undefined;
      }),
    });
    desktopUse = { driver, desktop, ...(options.inbox === false ? {} : { inbox: startInbox(options.inbox ?? {}) }) };
    faults.clear('desktop');
    changed(before);
    return undefined;
  }
  /**
   * Foreground mode, on top of desktop control: turning it on asks the user, through UAC, to let a helper run as
   * administrator, and the desktop tool works the whole screen until it is turned off or the process ends. Nothing
   * keeps it across a restart, so each time it is on the user has approved it. Returns why it could not, or nothing.
   */
  let foregroundStarting: Promise<string | undefined> | undefined;
  async function startForeground(): Promise<string | undefined> {
    if (foregroundStarting) return foregroundStarting;
    const run = (async (): Promise<string | undefined> => {
      const before = revision();
      if (!desktopUse) return '先打开桌面控制';
      if (desktopUse.foreground) return undefined;
      const about = desktopUse.desktop.about?.();
      const target: L3Target = about?.exe ? { exe: about.exe, title: about.title } : { screen: true };
      try {
        const decision = await l3.request({ target, action: 'foreground-mode', scope: 'session', reason: '进入前台模式：使用真实鼠标键盘完成必须前台输入的任务' });
        if (!decision.allowed) return decision.message;
      } catch (error) { return errorText(error); }
      if (!desktopUse) { l3.clearGrants(); return '桌面控制已经关掉了'; }
      if (desktopUse.foreground) return undefined;
      const driver = options.foregroundDriver?.(events) ?? createDesktopDriver({ faults, events, elevated: true });
      try { await driver.start?.(); }
      catch (error) { driver.stop(); l3.clearGrants(); return errorText(error); }
      if (!desktopUse) { driver.stop(); l3.clearGrants(); return '桌面控制已经关掉了'; }
      desktopUse.foreground = { driver, screen: createScreen({ hands: driver, eyes: desktopUse.driver, companion, signFault, audit: audited, l3 }) };
      changed(before);
      return undefined;
    })();
    foregroundStarting = run;
    try { return await run; }
    finally { if (foregroundStarting === run) foregroundStarting = undefined; }
  }
  /** The user's own switch: remembered even when the UAC request is refused, in which case background mode stays on. */
  async function setForeground(on: boolean): Promise<string | undefined> {
    const before = revision();
    if (!on) { userForeground = false; stopForeground(); changed(before); return undefined; }
    const why = await startForeground();
    userForeground = !why;
    return why;
  }
  /**
   * Which mode this step runs in: a per-app policy speaks first, and without one the user's global mode stands.
   * A policy that says foreground borrows the administrator helper only for as long as the agent stays on that
   * program, so the global switch the user sees never moves; a refusal makes this one step fail, as the contract says.
   */
  async function decideMode(input: Record<string, unknown>): Promise<Exclude<DesktopMode, 'off'>> {
    const global: Exclude<DesktopMode, 'off'> = sessionUse && !sessionUse.previewOnly ? 'session' : userForeground ? 'foreground' : 'background';
    if (!desktopUse) return global;
    const policies = stepPolicies();
    const action = typeof input.action === 'string' ? input.action : '';
    const named = typeof input.app === 'string' ? input.app.trim() : '';
    const surface = activeMode === 'foreground' ? desktopUse.foreground?.screen : desktopUse.desktop;
    const about = surface?.about?.();
    let target: PolicyTarget | undefined = named ? { app: named } : about ? { app: about.app, exe: about.exe, title: about.title } : undefined;
    // Which program this step is on: the one it names, else the one the agent is already on. A step on the program
    // whose policy chose the mode keeps it, so a click after an open neither asks for UAC again nor drops to desktop.
    const who = named || target?.app;
    const same = activeMode !== undefined && who !== undefined && who === activeFor;
    if (!policies.length || !target) {
      if (!policies.length && activeMode === 'foreground' && !userForeground) { stopForeground(); activeMode = undefined; activeFor = undefined; }
      return same || who === undefined ? (activeMode ?? global) : global;
    }
    // A program not open yet cannot be told by its executable: look it up in the window list so exe: policies know it too.
    if (named && !target.exe) {
      try {
        const found = windowsNamed(await desktopUse.desktop.windows(), named)[0];
        if (found) target = { app: named, exe: found.exe, title: found.title };
      } catch { /* nothing listed: match by the agent's name alone */ }
    }
    const decided = matchAppPolicy(policies, target)?.mode;
    return decided ?? (same ? activeMode : undefined) ?? global;
  }
  /** Reads the per-app policies and reports a broken file through Faults (which only notifies when the text changes). */
  function stepPolicies() {
    const policies = readAppPolicies();
    const fault = policiesFault();
    if (fault) faults.set('app-policies', fault);
    else faults.clear('app-policies');
    return policies;
  }
  /** Hands this step to the mode the policies chose; a foreground policy that cannot start its helper fails this step. */
  async function pick(input: Record<string, unknown>): Promise<{ live: Pick<Desktop, 'act'>; screen: boolean } | undefined> {
    if (!desktopUse && !sessionUse) return undefined;
    const action = typeof input.action === 'string' ? input.action : '';
    const named = typeof input.app === 'string' ? input.app.trim() : '';
    const surface = activeMode === 'foreground' ? desktopUse?.foreground?.screen : desktopUse?.desktop;
    const about = surface?.about?.();
    const who = named || about?.app;
    const same = activeMode !== undefined && who !== undefined && who === activeFor;
    const mode = await decideMode(input);
    const policies = stepPolicies();
    if (policies.length > 0) {
      let ceilingTarget: PolicyTarget | undefined = named ? { app: named } : about ? { app: about.app, exe: about.exe, title: about.title } : undefined;
      if (named && desktopUse && (!ceilingTarget || !ceilingTarget.exe)) {
        try {
          const found = windowsNamed(await desktopUse.desktop.windows(), named)[0];
          if (found) ceilingTarget = { app: named, exe: found.exe, title: found.title };
        } catch { /* match by app name alone */ }
      }
      if (ceilingTarget) checkPolicyCeiling(matchAppPolicy(policies, ceilingTarget), mode);
    }
    if (mode === 'session') {
      if (!sessionUse || sessionUse.previewOnly) { const why = await startSession(false); if (why) throw new Error(`这个程序按你的设置要用 session 模式，但没能打开子会话：${why}`); }
      if (action === 'open' || !same) {
        if (activeMode === 'foreground' && !userForeground) stopForeground();
        activeMode = 'session'; activeFor = who;
      }
      touchSession();
      return { live: sessionUse!.desktop as unknown as Pick<Desktop, 'act'>, screen: false };
    }
    if (!desktopUse) return undefined;
    if (mode === 'foreground' && !desktopUse.foreground) {
      const why = await startForeground();
      if (why) throw new Error(`这个程序按你的设置要用前台模式，但没能启动管理员助手：${why}`);
    }
    if (action === 'open' || !same) {
      if (activeMode === 'foreground' && !userForeground && mode !== 'foreground') stopForeground();
      activeMode = mode === 'foreground' || mode === 'background' ? mode : undefined;
      activeFor = activeMode ? who : undefined;
    }
    if (mode === 'foreground' && desktopUse.foreground) return { live: desktopUse.foreground.screen, screen: true };
    return { live: desktopUse.desktop, screen: false };
  }
  /**
   * One switch for the four modes. `foreground` asks the user through UAC; when that request is refused the
   * background mode stays on, so a refusal never leaves the agent without the computer it already had.
   */
  /**
   * The settings page and this server share `desktop-mode.json`: the page writes the user's choice and
   * cli.ts polls the file. A mode the agent switches here must land in that same file, or the next poll
   * would switch it right back. It records what actually happened, not what was asked for: a refused
   * foreground switch leaves background on, and the file says background.
   */
  function rememberDesktopMode(): void {
    const file = join(options.dataDir, DESKTOP_MODE_FILE);
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(options.dataDir, { recursive: true });
      writeFileSync(temporary, `${JSON.stringify({ desktopMode: desktopMode() })}\n`, 'utf8');
      renameSync(temporary, file);
    } catch (error) {
      try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
      options.log?.(`没能记下桌面模式：${errorText(error)}`);
    }
  }

  /**
   * One switch for the four modes. `foreground` asks the user through UAC; when that request is refused the
   * background mode stays on, so a refusal never leaves the agent without the computer it already had.
   */
  async function setDesktopMode(mode: DesktopMode, opts: { remember?: boolean } = {}): Promise<string | undefined> {
    const why = await applyDesktopMode(mode);
    // 启动时自动应用保存的模式失败（授权被拒、子会话起不来）会退回实际模式；那时绝不能把回退值写回文件，
    // 否则用户上次在设置页选好的模式会被 background 覆盖，下次重启就再也回不去。交互式切换照旧记下实际模式。
    if (opts.remember !== false) rememberDesktopMode();
    return why;
  }

  async function applyDesktopMode(mode: DesktopMode): Promise<string | undefined> {
    if (mode === 'session') {
      // 停止已排队时，旧 sessionUse 还在：不能把“已切到 session”当成成功，必须等旧停止收尾后重新启动。
      while (sessionStopInProgress) await sessionStopInProgress.catch(() => {});
      if (sessionUse && !sessionUse.previewOnly) return undefined;
      // 用户显式切到子会话：清掉失败冷却，立即重试一次；预览专用会话会被转为常驻。
      const why = await startSession(true);
      if (why) return why;
      // 从 foreground 切过来时要收掉前台屏幕，不然工具层仍优先用那块屏幕（看不到子会话）。
      await setForeground(false);
      faults.clear('foreground-mode');
      return undefined;
    }
    if (sessionUse) await stopSession('switch');
    if (mode === 'off') {
      // 关闭桌面控制就是任务结束：先关掉本任务新打开的窗口，再收掉 helper（关窗要趁 helper 还在）。
      if (desktopUse) { try { await desktopUse.desktop.endTask(); } catch { /* 关不掉也别挡住关闭 */ } }
      setDesktop(false); faults.clear('foreground-mode'); return undefined;
    }
    const why = setDesktop(true);
    if (why) return why;
    if (mode === 'background') { faults.clear('foreground-mode'); return await setForeground(false); }
    const refused = await setForeground(true);
    // A refused UAC prompt is worth saying out loud; the background mode the agent already had stays on.
    if (refused) faults.set('foreground-mode', `前台模式没有打开，用的是后台模式：${refused}`);
    else faults.clear('foreground-mode');
    return refused;
  }

  /**
   * 工具层的一条审计：page_*、computer_use、procedure_*、inbox_read、desktop_mode 都是 agent 在用户这边做的事。
   * desktop 自己的每一步在动作层已经记过（turns 里），这里不重复。
   */
  function auditedTool(name: string, args: Record<string, unknown>, ok: boolean, text: string, ms: number, error?: unknown): void {
    if (name === 'desktop') return;
    try {
      const code = ok ? (text.includes('检测到急停（desktop-stopped）') ? 'DESKTOP_STOPPED' : undefined) : extractErrorCode(error ?? text);
      audit.record({
        at: new Date(), tool: name, action: toolPhrase(name, args), app: '', ok, result: text,
        reason: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined,
        ms,
        ...(code ? { code } : {}),
      });
    } catch { /* 审计坏了也不能弄坏一次工具调用 */ }
  }

  const signalsHash = (text: string) => createHash('sha256').update(text).digest('hex');
  /** 当前页面可见文本 + 标题地址的廉价指纹（只在启用且变更类动作成功时算；走只读接口，不标污点）。 */
  async function pageFingerprint(): Promise<string | null> {
    try {
      const status = (browser as unknown as { status?: () => { state?: string } }).status?.();
      if (!status || status.state !== 'running') return null;
      return await browser.run(async page => {
        const where = await page.location();
        let text = '';
        try {
          const value = await page.evaluate('return document.body ? String(document.body.innerText ?? "") : ""', {});
          if (typeof value === 'string') text = value;
        } catch { /* 读不到正文（如只读桥接）时只用标题与地址 */ }
        return signalsHash(`${where}\n${text}`);
      });
    } catch { return null; }
  }
  const FINGERPRINT_EDGE = 64;
  function fingerprintFile(): string { return join(tmpdir(), `evolution-cu-signals-${process.pid}-${randomBytes(6).toString('hex')}.jpg`); }
  /** 桌面指纹：绑定窗口状态（或前台/子会话窗口身份）+ 助手截图的 16×16 print；取不到返回 null（未知）。 */
  async function desktopFingerprint(): Promise<string | null> {
    const file = fingerprintFile();
    const shotArgs = () => ({ file, edge: FINGERPRINT_EDGE, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 });
    try {
      const mode = desktopMode();
      if (mode === 'session' && sessionUse) {
        const about = sessionUse.desktop.about?.();
        const shot = about?.hwnd !== undefined
          ? await sessionUse.helper.call('shot', { hwnd: about.hwnd, ...shotArgs() })
          : await sessionUse.helper.call('screen', shotArgs());
        const print = typeof shot.print === 'string' ? shot.print : '';
        return print ? signalsHash(`session|${about?.exe ?? ''}|${about?.title ?? ''}|${print}`) : null;
      }
      if (mode === 'foreground' && desktopUse?.foreground) {
        const about = desktopUse.foreground.screen.about?.();
        const shot = await desktopUse.foreground.driver.call('screen', shotArgs());
        const print = typeof shot.print === 'string' ? shot.print : '';
        return print ? signalsHash(`screen|${about?.exe ?? ''}|${about?.title ?? ''}|${print}`) : null;
      }
      if (desktopUse) {
        const state = await desktopUse.desktop.winState?.();
        if (!state) return null;
        const shot = await desktopUse.driver.call('shot', { hwnd: state.hwnd, ...shotArgs() });
        const print = typeof shot.print === 'string' ? shot.print : '';
        return print ? signalsHash(`desktop|${JSON.stringify(state)}|${print}`) : null;
      }
      return null;
    } catch { return null; }
    finally { try { rmSync(file, { force: true }); } catch { /* ignore */ } }
  }
  /** 变更类动作前后的廉价指纹（只在启用时按需调用；取不到就是未知，计数清零）。 */
  async function actionFingerprint(name: string): Promise<string | null> {
    if (name.startsWith('page_')) return await pageFingerprint();
    if (name === 'desktop') return await desktopFingerprint();
    return null;
  }
  /** 原子写信号快照（tmp + rename）；写失败吞掉，绝不影响工具调用本身。 */
  function writeSignals(snapshot: ThinkingSignalSnapshot): void {
    try {
      mkdirSync(options.dataDir, { recursive: true });
      durableWrite(signalsFile, JSON.stringify(snapshot) + '\n');
    } catch (error) {
      try { options.log?.(`没能写思考强度信号：${errorText(error)}`); } catch { /* ignore */ }
    }
  }

  /** 用户主动 init：临时把桌面控制打开（不启动助手），这样桌面自测也有东西可测。 */
  async function init(opts: { full?: boolean; selftest?: boolean; allowNetwork?: boolean; sessionEnv?: boolean; scan?: InitOptions['scan']; selftestRun?: InitOptions['selftestRun'] } = {}): Promise<InitReport> {
    const was = desktopUse !== undefined;
    if (!was) setDesktop(true);
    try {
      const report = await runInit({
        dataDir: options.dataDir, browser, ...(desktopUse ? { desktop: desktopUse.desktop } : {}),
        full: opts.full ?? true, selftest: opts.selftest ?? true, allowNetwork: opts.allowNetwork, report: 'init', log: options.log,
        sessionEnv: opts.sessionEnv, scan: opts.scan, selftestRun: opts.selftestRun,
        sessionEnvProbe: options.sessionEnvProbe ?? probeSessionEnv,
      });
      noteSessionEnvCheck(report.sessionEnv);
      return report;
    } finally {
      if (!was) setDesktop(false);
    }
  }
  /** DSH 每次启动时跑：总是增量扫描；第一次（还没有 init 报告）补一次完整扫描和自测。 */
  async function autoInit(): Promise<InitReport | undefined> {
    if (process.env.EVOLUTION_CU_NO_AUTO_INIT === '1') return undefined;
    const first = indexMissing(options.dataDir) || !hasInitReport(options.dataDir);
    options.log?.(first ? '第一次启动：完整扫描软件位置并自测…' : '启动检查：增量扫描软件位置…');
    try {
      const report = await runInit({
        dataDir: options.dataDir, browser, ...(desktopUse ? { desktop: desktopUse.desktop } : {}),
        full: first, selftest: first, allowNetwork: false, report: 'startup', alsoInitReport: first, log: options.log,
        sessionEnvProbe: options.sessionEnvProbe ?? probeSessionEnv,
      });
      noteSessionEnvCheck(report.sessionEnv);
      return report;
    } catch (error) {
      options.log?.(`启动检查失败：${errorText(error)}`);
      return undefined;
    }
  }

  return {
    faults, library, taint, handoff,
    /** 当前 handoff（手动接管）状态：没有在等待时返回 null。 */
    handoffState: () => handoff.state(),
    /** 用户点「继续」/「取消」（同进程测试与 CLI 用；设置页走文件跨进程）。 */
    handoffContinue: (id?: string) => {
      const ok = handoff.continue(id);
      // 一次性标志：继续后的下一次 call 写快照时带 handoffResumed（宿主据此升档）。
      if (ok) handoffResumedPending = true;
      return ok;
    },
    handoffCancel: (id?: string) => handoff.cancel(id),
    init,
    autoInit,
    /** 最近一次 init/autoInit 的子会话环境检查（只读快照）。 */
    sessionEnvCheck: () => sessionEnvCheck,
    /** The tools as they stand now; the list changes only with the user's switches. */
    tools,
    /** Runs one tool by name. A failure rejects with the reason the agent should read. */
    async call(name: string, args: unknown, signal: AbortSignal = new AbortController().signal): Promise<ToolResult> {
      const asked = (args ?? {}) as Record<string, unknown>;
      const overrides: SignalOverrides = {};
      return await callSignals.run(overrides, async () => {
        // 思考强度信号：未启用（follow-host）时既不读指纹也不写盘（零侵入）。
        const signalsOn = signalsGate.isEnabled();
        const changeAction = signalsOn && isChangeAction(name, asked);
        const fingerprintBefore = changeAction ? await actionFingerprint(name) : null;
        /** 每次调用结束写一次快照（成功与失败都写）；写失败吞掉。 */
        const finishSignals = async (ok: boolean, text: string): Promise<void> => {
          const resumed = handoffResumedPending || overrides.handoffResumed === true;
          if (!signalsOn) { consecutiveNoChange = 0; handoffResumedPending = false; return; }
          const eligible = ok && changeAction;
          const fingerprintAfter = eligible ? await actionFingerprint(name) : null;
          consecutiveNoChange = nextNoChangeCount(consecutiveNoChange, { eligible, before: fingerprintBefore, after: fingerprintAfter });
          handoffResumedPending = false;
          writeSignals(buildSignalSnapshot({
            tool: name, at: new Date().toISOString(), ok, text,
            consecutiveNoChange, tainted: taint.dirty(), taintCount: taint.list().length, handoffResumed: resumed,
            ...(overrides.outward === true ? { outward: true } : {}),
            ...(overrides.repair === true ? { repair: true } : {}),
            ...(overrides.anchorMiss === true ? { anchorMiss: true } : {}),
          }));
        };
        if (handoff.active() && name !== 'computer_use') {
          const waiting = handoff.state();
          const message = `HANDOFF_ACTIVE：用户正在手动操作${waiting?.prompt ? `：${waiting.prompt}` : ''}。等用户在 DSH 设置页点「继续」后再调用 ${name}`;
          await finishSignals(false, message);
          throw new Error(message);
        }
        const tool = tools().find(entry => entry.name === name);
        if (!tool) {
          const message = `没有 ${name} 这个工具${name === 'desktop' ? '：桌面控制没有打开，要请用户打开' : ''}`;
          await finishSignals(false, message);
          throw new Error(message);
        }
        const isPageTool = name.startsWith('page_');
        const runTool = async (): Promise<ToolResult> => {
          if (isPageTool) await beginBrowserBanner();
          try {
            return await tool.execute(args as Record<string, unknown>, { signal });
          } finally {
            if (isPageTool) finishBrowserBanner();
          }
        };
        let result: ToolResult;
        const startedAt = Date.now();
        try { result = isPageTool ? await runPageSerialized(runTool) : await runTool(); }
        catch (error) {
          const msg = errorText(error);
          await finishSignals(false, msg);
          auditedTool(name, asked, false, msg, Date.now() - startedAt, error);
          throw new Error(msg + asides(), { cause: error });
        }
        auditedTool(name, asked, true, result.text, Date.now() - startedAt);
        pushPipFromResult(name, asked, result);
        await finishSignals(true, result.text);
        return { ...result, text: result.text + asides() };
      });
    },
    desktopOn: () => desktopUse !== undefined || sessionUse !== undefined,
    foregroundOn: () => userForeground,
    /** off / background / foreground, as one word rather than something the host has to infer. */
    desktopMode,
    setDesktop,
    setForeground,
    setDesktopMode,
    /** 设置页预览开关：无活动子会话时按需拉起临时预览会话，关闭预览时停掉它。 */
    previewSession,
    /** 设置页「一键停下」：异步停止当前子会话并立即回包。 */
    stopSessionFromUi,
    /** Syncs top capsule visibility with the thought & audit overlays so all three appear and hide together. */
    setOverlayActive,
    /** Stops the agent as the banner's stop button does: every action on the computer is refused until `release`. */
    halt,
    /** The user lets the agent use the computer again after a stop. */
    release(): void { desktopUse?.desktop.release(); desktopUse?.foreground?.screen.release(); sessionUse?.desktop.release(); },
    halted: () => desktopUse?.desktop.halted() === true || desktopUse?.foreground?.screen.halted() === true || sessionUse?.desktop.halted() === true,
    /** The routine on the host's own schedule: every `onAlarm` procedure once, a line each; nothing when there are none. */
    routines: () => routines(),
    status: () => ({
      browser: browser.status(), dir: library.dir,
      categories: library.categories().map(({ name, guide }) => ({
        name, guide: guide.trim() !== '',
        operations: library.list().filter(entry => entry.procedure.category === name).map(({ procedure, path }) => ({ name: procedure.name, description: procedure.description, onAlarm: procedure.onAlarm === true, last: library.lastRun(path) ?? null })),
      })),
      desktop: desktopUse ? { running: desktopUse.driver.running(), mode: desktopMode(), foreground: userForeground, halted: desktopUse.desktop.halted(), recent: (desktopUse.foreground?.screen ?? desktopUse.desktop).recent().slice(0, 5) } : null,
      inbox: desktopUse?.inbox ? { ...desktopUse.inbox.status(), unread: mailbox.length } : null,
      faults: faults.list(),
    }),
    /** Brings the agent's browser window forward, for the user to log in or watch. */
    show: () => browser.show(),
    /** Uninstall/explicit cleanup: kill the managed browser tree and remove its isolated profile/cache. */
    cleanupBrowser: () => { if (typeof (browser as unknown as { cleanup?: () => void }).cleanup === 'function') (browser as unknown as { cleanup: () => void }).cleanup(); },
    stop: () => { overlayActive = false; void closeBrowserBanner(); stopSessionStartupGuard(); browser.stop(); void stopSession('exit').catch(() => {}); stopDesktop(); library.clearFaults(); faults.clear('computer', 'desktop', 'foreground-mode'); },
  };
}
/** 去掉 URL 查询串与片段，避免把 token/code 等凭据写进审计 action。 */
function redactUrl(raw: string): string {
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (!parsed.search && !parsed.hash) return raw;
    return `${parsed.origin}${parsed.pathname}${parsed.search ? '?[redacted]' : ''}`;
  } catch {
    return raw.split(/[?#]/, 1)[0] ?? raw;
  }
}

/** 审计里的 action：工具名加上这次用的参数；中文说法在 audit.ts 那边生成。 */
function toolPhrase(name: string, args: Record<string, unknown>): string {
  const said = (key: string) => typeof args[key] === 'string' ? args[key] as string : '';
  const shown = (key: string) => args[key] === undefined || args[key] === null ? '' : String(args[key]);
  switch (name) {
    case 'page_open': return `page_open ${redactUrl(said('url'))}`.trim();
    case 'page_read': return `page_read ${[shown('page'), shown('ref')].filter(Boolean).join(' ')}`.trim();
    case 'page_click': return `page_click ${shown('ref')}`.trim();
    // 在页面里打的字可能是密码，审计只留编号，不留内容。
    case 'page_type': return `page_type ${shown('ref')}`.trim();
    case 'page_press': return `page_press ${said('key')}`.trim();
    case 'page_scroll': return `page_scroll ${said('direction')} ${shown('ref')}`.trim();
    case 'page_wait': return `page_wait ${shown('ref')}`.trim();
    case 'page_shot': return 'page_shot';
    case 'page_eval': return 'page_eval';
    case 'page_close': return `page_close ${said('id')}`.trim();
    case 'computer_use': return `computer_use ${said('target')}`.trim();
    case 'procedure_run': return `procedure_run ${said('path')}`.trim();
    case 'procedure_save': return 'procedure_save';
    case 'procedure_note': return `procedure_note ${said('category')}`.trim();
    case 'procedure_routines': return 'procedure_routines';
    case 'inbox_read': return 'inbox_read';
    case 'desktop_mode': return `desktop_mode ${said('mode')}`.trim();
    default: return name;
  }
}
export type ComputerUse = ReturnType<typeof createComputerUse>;
