import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { errorText, type Faults } from '../shared/faults.ts';

export type DesktopDriver = ReturnType<typeof createDesktopDriver>;

/** A call that hangs this long has an unknown outcome; the helper is killed rather than trusted again. */
const CALL_MS = 30_000;
/** How long the user has to answer the UAC prompt that starts foreground mode's helper. */
const ELEVATE_MS = 120_000;
/** Starts that end before any reply, in a row, after which it stays down until the switch is turned off and on. */
const MAX_FAILED_STARTS = 2;
// Shipped as source (package.json `files`), so the same path holds from `src/` and from the built `lib/`.
export const HELPER_SCRIPT = fileURLToPath(new URL('../../src/desktop/win32.ps1', import.meta.url));
const POWERSHELL = ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER_SCRIPT];
/** Words the elevated helper's launcher says when the user declines the UAC prompt (English and Chinese Windows). */
const DECLINED = /canceled by the user|cancelled by the user|已被用户取消|操作已取消/i;

interface Pending { resolve(data: Record<string, unknown>): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
/** One running helper as the driver sees it: lines go in, lines come out, and it says once when it is gone. */
interface Link { write(line: string): void; end(): void }

/** First non-empty line of a child's stderr, trimmed and cut short so it fits in an error message. */
function firstLine(text: string, max = 200): string {
  const line = text.split(/\r?\n/).map(item => item.trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
/** PowerShell single-quoted literal: backslashes are literal, a quote is doubled. */
function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * The Windows helper (`win32.ps1`) in a child process, started on first use and ended with the module. A crash or a
 * hung call fails what is pending, is a fault, and the next call starts it again; starts that keep dying stop there,
 * so a broken machine is said once instead of relaunched on every step. The agent's inbox runs a helper of its own (`as`), so
 * a slow step of the agent's and a look at the notifications never wait on each other.
 *
 * `elevated` is foreground mode's helper: started as administrator, so the user approves it once through UAC. A UAC
 * prompt cannot share stdin and stdout, so it dials back to a pipe opened here and proves itself with a one-time key.
 * It is never restarted behind the user's back: once it is gone, foreground mode is over until it is turned on again.
 */
export function createDesktopDriver(deps: {
  faults: Faults;
  command?: string[];
  callMs?: number;
  as?: { fault: string; name: string; stopped: string };
  events?(name: string, payload?: Record<string, unknown>): void;
  elevated?: boolean;
  elevateMs?: number;
  /** Diagnostics for foreground start / pipe handshake / launcher exit / stop; never includes the one-time key. */
  log?: (text: string) => void;
  /** Test seam: starts the elevated helper for this pipe instead of going through the UAC launcher. */
  launchElevated?: (info: { pipe: string; key: string; helper: string }) => ChildProcess;
}) {
  const [program, ...programArgs] = deps.command ?? POWERSHELL, callMs = deps.callMs ?? CALL_MS;
  const { fault: FAULT, name, stopped } = deps.as ?? (deps.elevated
    ? { fault: 'computer-foreground', name: '前台模式的助手', stopped: '前台模式已停止' }
    : { fault: 'computer-desktop', name: '桌面控制的助手', stopped: '桌面控制关掉了' });
  const note = (text: string): void => { try { deps.log?.(`${deps.elevated ? '前台模式' : '桌面助手'}：${text}`); } catch { /* 日志失败不影响动作 */ } };
  const pending = new Map<number, Pending>();
  let link: Link | undefined, starting: Promise<Link> | undefined, nextId = 1, failedStarts = 0, answered = false, halted: string | undefined;
  /** The elevated start attempt `starting` currently stands for; `stop()` or a newer start clears it. */
  let attempt: Promise<Link> | undefined;
  let stopNote = stopped;
  let cancelElevated: ((why: string) => void) | undefined;
  let elevatedCleanup: (() => void) | undefined;

  function failAll(why: string): void {
    for (const [id, entry] of pending) { clearTimeout(entry.timer); entry.reject(new Error(why)); pending.delete(id); }
  }
  function lost(gone: Link, why: string): void {
    if (link !== gone) return;
    link = undefined;
    if (deps.elevated) halted = `${name}退出了：${why}。要再用前台模式，请用户把它关掉再打开（会再确认一次管理员权限）`;
    else if (!answered && ++failedStarts >= MAX_FAILED_STARTS) halted = `${name}起不来：${why}`;
    note(`助手退出：${why}`);
    deps.faults.set(FAULT, halted ?? `${name}退出了：${why}，下一次用时重新启动`);
    failAll(`${name}退出了：${why}`);
    if (deps.elevated) { elevatedCleanup?.(); elevatedCleanup = undefined; }
  }
  function settle(line: string): void {
    let message: { id?: number; data?: Record<string, unknown>; error?: string; event?: string };
    try { message = JSON.parse(line) as typeof message; } catch { return; }
    // Not an answer: something the helper saw happen, such as the user stopping it.
    if (typeof message.event === 'string') { deps.events?.(message.event, message as Record<string, unknown>); return; }
    const entry = message.id === undefined ? undefined : pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id!); clearTimeout(entry.timer);
    answered = true; failedStarts = 0; deps.faults.clear(FAULT);
    if (message.error !== undefined) entry.reject(new Error(message.error)); else entry.resolve(message.data ?? {});
  }

  function startChild(): Link {
    answered = false;
    const started: ChildProcess = spawn(program!, programArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    const made: Link = { write: line => started.stdin!.write(line), end: () => { started.stdin?.end(); started.kill(); } };
    started.stderr!.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-500); });
    createInterface({ input: started.stdout! }).on('line', settle);
    started.stdin!.on('error', () => { /* the exit handler says why it went away */ });
    started.on('error', error => lost(made, errorText(error)));
    started.on('exit', (code, signal) => lost(made, stderr.trim().split('\n').at(-1)?.trim() || `退出码 ${code ?? signal}`));
    return made;
  }
  /** Opens a pipe only this run knows, starts the helper through UAC, and takes the first connection that says the key. */
  function startElevated(): Promise<Link> {
    answered = false;
    const pipe = `evolution-cu-${randomBytes(16).toString('hex')}`, key = randomBytes(24).toString('hex');
    const elevateMs = deps.elevateMs ?? ELEVATE_MS;
    const startedAt = Date.now();
    // -Verb RunAs has no stderr redirection (Start-Process puts -Verb and -RedirectStandard* in different parameter
    // sets), so the default launcher runs a tiny elevated wrapper that writes the helper's own stderr and exit code to
    // temp files. A helper that dies before dialing back is then reported as a crash instead of a silent timeout.
    const token = randomBytes(6).toString('hex');
    const wrapperFile = join(tmpdir(), `evolution-cu-foreground-${token}.ps1`);
    const errFile = join(tmpdir(), `evolution-cu-foreground-${token}.err`);
    const exitFile = join(tmpdir(), `evolution-cu-foreground-${token}.exit`);
    const cleanNow = (): void => { for (const file of [wrapperFile, exitFile, errFile]) { try { rmSync(file, { force: true }); } catch { /* ignore */ } } };
    const cleanSoon = (): void => { cleanNow(); const later = setTimeout(cleanNow, 2500); later.unref?.(); };
    elevatedCleanup = cleanSoon;
    note(`提权助手启动中：管道 ${pipe}，等待握手上限 ${elevateMs} ms`);
    return new Promise<Link>((resolve, reject) => {
      let settled = false;
      let launcherChild: ReturnType<typeof spawn> | undefined;
      let crashTimer: ReturnType<typeof setInterval> | undefined;
      const readErr = (): string => { try { return existsSync(errFile) ? readFileSync(errFile, 'utf8').trim() : ''; } catch { return ''; } };
      const server: Server = createServer((socket: Socket) => {
        if (settled) { socket.destroy(); return; }
        note('管道收到连接，等待 hello 校验');
        let proven = false;
        createInterface({ input: socket }).on('line', line => {
          if (proven) { settle(line); return; }
          let hello: unknown;
          try { hello = (JSON.parse(line) as { hello?: unknown }).hello; } catch { /* not the helper */ }
          // Anything else that found the pipe is not the helper this run started.
          if (hello !== key || settled) { note('管道连接未通过 hello 校验，已断开'); socket.destroy(); return; }
          proven = true; settled = true; clearTimeout(timer); if (crashTimer) clearInterval(crashTimer); cancelElevated = undefined; server.close();
          note(`提权助手已连上管道并通过 hello 校验（耗时 ${Date.now() - startedAt} ms）`);
          const made: Link = { write: text => socket.write(text), end: () => socket.destroy() };
          socket.on('close', () => {
            const said = readErr();
            lost(made, said ? `和插件的连接断了（助手 stderr：${firstLine(said)}）` : '和插件的连接断了');
          });
          socket.on('error', () => { /* close follows */ });
          resolve(made);
        });
      });
      const fail = (why: string, source: 'crash' | 'timeout' | 'cancelled' | 'error'): void => {
        if (settled) return;
        settled = true; clearTimeout(timer); if (crashTimer) clearInterval(crashTimer); cancelElevated = undefined;
        note(`启动失败（${source}）：${why}`);
        elevatedCleanup?.(); elevatedCleanup = undefined;
        try { server.close(); } catch { /* ignore */ }
        try { launcherChild?.kill(); } catch { /* ignore */ }
        reject(new Error(why));
      };
      cancelElevated = (why: string) => fail(why, 'cancelled');
      const timer = setTimeout(() => {
        const said = readErr();
        if (said) fail(`提权助手启动崩溃：${firstLine(said)}（${Math.round(elevateMs / 1000)} 秒内没有连上管道）`, 'crash');
        else fail(`命名管道握手超时：${Math.round(elevateMs / 1000)} 秒内提权助手没有连上（管道 ${pipe}）`, 'timeout');
      }, elevateMs);
      server.on('error', error => fail(`提权助手启动崩溃：${errorText(error)}`, 'error'));
      server.listen(`\\\\.\\pipe\\${pipe}`, () => {
        if (settled) return;
        let launcher: ChildProcess;
        if (deps.launchElevated) {
          try { launcher = deps.launchElevated({ pipe, key, helper: HELPER_SCRIPT }); }
          catch (error) { fail(`提权助手启动崩溃：${errorText(error)}`, 'crash'); return; }
        } else {
          const wrapper = [
            "$ErrorActionPreference = 'Continue'",
            `$helper = ${psQuote(HELPER_SCRIPT)}`,
            `$pipe = ${psQuote(pipe)}`,
            `$key = ${psQuote(key)}`,
            `$errFile = ${psQuote(errFile)}`,
            `$exitFile = ${psQuote(exitFile)}`,
            '$code = 1',
            'try {',
            '  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $helper -Pipe $pipe -Key $key 2> $errFile',
            '  $code = $LASTEXITCODE',
            '} catch {',
            '  try { Add-Content -LiteralPath $errFile -Value ($_ | Out-String) -Encoding UTF8 } catch { }',
            '  $code = 1',
            '}',
            'try { [System.IO.File]::WriteAllText($exitFile, [string]$code) } catch { }',
            '',
          ].join('\r\n');
          try { writeFileSync(wrapperFile, '\uFEFF' + wrapper, 'utf8'); } catch (error) { fail(`提权助手启动崩溃：写启动器脚本失败：${errorText(error)}`, 'error'); return; }
          // The launcher only asks Windows to start the helper as administrator; the helper itself dials the pipe.
          const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `"${wrapperFile}"`];
          launcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList ${args.map(psQuote).join(',')}`], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
          crashTimer = setInterval(() => {
            if (settled) return;
            let code = '';
            try { if (existsSync(exitFile)) code = readFileSync(exitFile, 'utf8').trim(); } catch { /* ignore */ }
            if (!code) return;
            const said = readErr();
            fail(`提权助手启动崩溃：${firstLine(said) || `提权助手退出码 ${code}`}（未连上管道）`, 'crash');
          }, 250);
          crashTimer.unref?.();
        }
        launcherChild = launcher;
        let said = '';
        launcher.stderr?.on('data', (chunk: Buffer) => { said = (said + chunk.toString('utf8')).slice(-2000); });
        launcher.on('error', error => fail(`提权助手启动崩溃：${errorText(error)}`, 'crash'));
        launcher.on('exit', (code, signal) => {
          note(`提权启动器退出：code=${code ?? signal}${said.trim() ? `，stderr=${firstLine(said)}` : ''}`);
          if (code) fail(DECLINED.test(said) ? '用户没有同意管理员权限' : `提权助手启动崩溃：${firstLine(said) || `启动器退出码 ${code}`}`, 'crash');
        });
      });
    });
  }
  function send(target: Link, op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`助手 ${callMs / 1000} 秒没有回应，结果不明：先 desktop shot 看看现在的样子`));
        if (link === target) { target.end(); lost(target, '一次调用卡住了'); }
      }, callMs);
      pending.set(id, { resolve, reject, timer });
      target.write(`${JSON.stringify({ id, op, args })}\n`);
    });
  }
  function ready(): Promise<Link> {
    if (halted) return Promise.reject(new Error(halted));
    if (link) return Promise.resolve(link);
    if (!deps.elevated) return Promise.resolve(link = startChild());
    if (starting) return starting;
    const mine = startElevated();
    attempt = mine;
    const chain = mine.then(made => {
      // A stop() (or a newer start) happened after the helper dialed back: do not keep a helper nobody is waiting for.
      if (attempt !== mine) { made.end(); throw new Error(stopNote); }
      link = made; deps.faults.clear(FAULT); return made;
    }, (error: unknown) => {
      if (attempt !== mine) throw error;
      halted = `前台模式没有打开：${errorText(error)}`;
      deps.faults.set(FAULT, halted);
      throw new Error(halted);
    }).finally(() => { if (attempt === mine) { attempt = undefined; starting = undefined; } });
    starting = chain;
    return chain;
  }

  return {
    /** One helper operation by name, e.g. `windows` or `click`; a refusal rejects with the helper's reason. */
    call(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      // A helper already up takes the call at once, so stopping right after a call still fails it.
      if (!link && !deps.elevated && !halted) link = startChild();
      return link ? send(link, op, args) : ready().then(target => send(target, op, args));
    },
    /** Starts it now rather than on first use: foreground mode asks for administrator rights when it is turned on. */
    start: async (): Promise<void> => { await ready(); },
    running: () => link !== undefined,
    /** Ends the helper and forgets a halted start, so turning the switch on again tries afresh. */
    stop(reason?: string): void {
      const label = reason ?? (deps.elevated ? '用户主动停止' : undefined);
      const message = label ? `${stopped}（${label}）` : stopped;
      stopNote = message;
      const ending = link;
      note(`stop：${label ?? '未说明原因'}（${ending ? '结束已连接的助手' : cancelElevated ? '取消正在进行的启动' : '当前没有运行中的助手'}）`);
      link = undefined; halted = undefined; failedStarts = 0; starting = undefined; attempt = undefined;
      cancelElevated?.(`前台模式启动已取消（${label ?? '已停止'}）`);
      failAll(message);
      ending?.end();
      elevatedCleanup?.(); elevatedCleanup = undefined;
      deps.faults.clear(FAULT);
    },
  };
}
