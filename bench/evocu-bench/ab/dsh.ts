// bench/evocu-bench/ab/dsh.ts
// Spawning the dsh CLI on Windows: --dsh may be a .cmd shim (C:\...\dsh.cmd), which needs cmd.exe /d /s /c
// with cmd-style quoting; the prompt is a single quoted argument. Also probes `dsh -V` and handles timeouts.

import { spawn } from 'node:child_process';

export interface DshCliArgsOptions {
  profile: string;
  patches: string[];
  approvalPolicy: string;
  permissionMode: string | null;
  prompt: string;
}

/** `dsh --profile <p> --patch <overlay>... --json --approval-policy never [--permission-mode <preset>] "<prompt>"` */
export function buildDshArgs(options: DshCliArgsOptions): string[] {
  const args = ['--profile', options.profile];
  for (const patch of options.patches) args.push('--patch', patch);
  args.push('--json', '--approval-policy', options.approvalPolicy);
  if (options.permissionMode) args.push('--permission-mode', options.permissionMode);
  args.push(options.prompt);
  return args;
}

const CMD_SAFE_ARG = /^[A-Za-z0-9_@+=:,./\\-]+$/;

/** Quotes one argument for the MS C runtime / cmd.exe command line; plain tokens (flags, paths without spaces) stay bare. */
export function quoteCmdArg(arg: string): string {
  if (arg.length > 0 && CMD_SAFE_ARG.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') { backslashes += 1; continue; }
    if (ch === '"') { out += '\\'.repeat(backslashes * 2) + '\\"'; backslashes = 0; continue; }
    if (backslashes > 0) { out += '\\'.repeat(backslashes); backslashes = 0; }
    out += ch;
  }
  if (backslashes > 0) out += '\\'.repeat(backslashes * 2);
  return out + '"';
}

export interface DshInvocation { command: string; args: string[]; verbatim: boolean }

/**
 * Builds the spawn invocation. On Windows a .cmd/.bat shim is run through cmd.exe /d /s /c "<command line>"
 * (Node 24 refuses to spawn .cmd directly); the outer quotes are stripped by cmd /s, leaving the quoted command.
 */
export function buildDshInvocation(dsh: string, args: string[], platform: string = process.platform, comspec: string = process.env.ComSpec || 'cmd.exe'): DshInvocation {
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(dsh)) {
    const commandLine = [dsh, ...args].map(quoteCmdArg).join(' ');
    return { command: comspec, args: ['/d', '/s', '/c', `"${commandLine}"`], verbatim: true };
  }
  return { command: dsh, args: [...args], verbatim: false };
}

export interface ProcessResult { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; error: string | null; finalMs?: number | null }

function killTree(child: ReturnType<typeof spawn>): void {
  if (process.platform === 'win32' && typeof child.pid === 'number') {
    // taskkill /T first: killing cmd.exe alone would orphan the harness process and its MCP/helper children.
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => { try { child.kill(); } catch { /* ignore */ } });
      return;
    } catch { /* ignore */ }
  }
  try { child.kill(); } catch { /* ignore */ }
}

export function runProcess(invocation: DshInvocation, options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; finishOnFinal?: boolean; finalGraceMs?: number }): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const startedAt = Date.now();
    let finalSeenAt: number | null = null;
    let finalTimer: NodeJS.Timeout | undefined;
    const finishOnFinal = options.finishOnFinal === true;
    const finalGraceMs = typeof options.finalGraceMs === 'number' ? options.finalGraceMs : 3000;
    const finish = (exitCode: number | null, error: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (finalTimer) clearTimeout(finalTimer);
      // A lingering MCP child may still hold the stdio pipes open; destroy them/unref so this process can exit.
      try { child?.stdout?.destroy(); child?.stderr?.destroy(); } catch { /* ignore */ }
      try { child?.unref(); } catch { /* ignore */ }
      resolve({ stdout, stderr, exitCode, timedOut, error, finalMs: finalSeenAt === null ? null : finalSeenAt - startedAt });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        windowsVerbatimArguments: invocation.verbatim,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish(null, error instanceof Error ? error.message : String(error));
      return;
    }
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      if (!finishOnFinal || finalSeenAt !== null) return;
      // Headless runs with an MCP server registered may linger after the terminal `final` event; finish on it and
      // let the grace timer kill the process tree (the NDJSON already contains everything the runner needs).
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const event = JSON.parse(trimmed) as { type?: unknown };
          if (event && event.type === 'final') { finalSeenAt = Date.now(); break; }
        } catch { /* partial or non-JSON line */ }
      }
      if (finalSeenAt !== null) {
        finalTimer = setTimeout(() => {
          if (settled) return;
          killTree(child);
          // Do not hang forever waiting for the close event after the kill.
          setTimeout(() => finish(null, null), 5000).unref?.();
        }, finalGraceMs);
      }
    });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code ?? null, null));
    if (options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, options.timeoutMs);
    }
  });
}

/** Runs dsh with the given CLI args in a dedicated cwd/env, capturing stdout/stderr with a hard timeout. */
export async function runDsh(dsh: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; platform?: string; finishOnFinal?: boolean; finalGraceMs?: number }): Promise<ProcessResult> {
  const invocation = buildDshInvocation(dsh, args, options.platform ?? process.platform);
  return runProcess(invocation, options);
}

/** Best-effort `dsh -V` probe; returns the trimmed first output line or 'unknown'. */
export async function probeDshVersion(dsh: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const result = await runDsh(dsh, ['-V'], { cwd, env, timeoutMs: 20000 });
  const line = `${result.stdout || ''}\n${result.stderr || ''}`.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!line) return 'unknown';
  const cleaned = line.replace(/^v/i, '');
  return /^[0-9]+\.[0-9]+/.test(cleaned) ? cleaned : 'unknown';
}
