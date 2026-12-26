// tests/win32LeakGuard.test.ts
// Memory/handle leak guards for src/desktop/win32.ps1: PruneStaleWindows() drops the per-hwnd caches for
// windows that no longer exist and LRU-evicts past 128 windows; Desk.Uia caps globally hung STA threads at
// MaxHungUiaThreads = 4 and refuses a new UIA thread with an exact message that directs the caller to shot.
// The behavioural cases extract production methods with GetMatchingBrace and compile them against a small
// in-memory Desk stub: no window, no desktop input, no user state.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WIN32_PATH = fileURLToPath(new URL('../src/desktop/win32.ps1', import.meta.url));
const SOURCE = readFileSync(WIN32_PATH, 'utf8');
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows only';

/** Get-MatchingBrace: the index of the brace closing text[openIndex], skipping C# comments and literals. */
export function GetMatchingBrace(text: string, openIndex: number): number {
  if (text[openIndex] !== '{') throw new Error('GetMatchingBrace: not an opening brace');
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new Error('GetMatchingBrace: unterminated block comment');
      i = end + 1;
      continue;
    }
    if (ch === '@' && next === '"') {
      i += 2;
      while (i < text.length) {
        if (text[i] === '"' && text[i + 1] === '"') { i += 2; continue; }
        if (text[i] === '"') break;
        i++;
      }
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === '\\') i += 2;
        else if (text[i] === '"') break;
        else i++;
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < text.length) {
        if (text[i] === '\\') i += 2;
        else if (text[i] === "'") break;
        else i++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('GetMatchingBrace: no matching closing brace');
}

/** The full text of a two-space-indented C# member whose signature line ends in '{'. */
function memberSource(name: string): string {
  const lines = SOURCE.split('\n');
  const startLine = lines.findIndex((line) => line.includes(name + '(') && line.includes('static') && line.trimEnd().endsWith('{'));
  if (startLine < 0) throw new Error('member not found: ' + name);
  const start = lines.slice(0, startLine).join('\n').length + 1;
  const open = SOURCE.indexOf('{', start);
  return SOURCE.slice(start, GetMatchingBrace(SOURCE, open) + 1);
}

const UIA_SOURCE = memberSource('Uia');
const PRUNE_SOURCE = memberSource('PruneStaleWindows');
const TOUCH_SOURCE = memberSource('UiaTouchWindow');
const DROP_SOURCE = memberSource('UiaDropWindow');

const HUNG_LIMIT_MESSAGE = 'UIA 全局滞留线程已达上限（4 个），不再新建 UIA 线程；改用 desktop shot 看截图、按像素操作。';

/** The small C# stub Desk the extracted methods compile against (all names mirror the production class). */
function buildProbe(): string {
  return [
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'using System.Threading;',
    '',
    'public static class Desk {',
    '  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }',
    '  public class UiaIdent { public string automationId; public string name; public string role; }',
    '  static readonly Dictionary<long, Dictionary<string, UiaIdent>> uiaIdentities = new Dictionary<long, Dictionary<string, UiaIdent>>();',
    '  static readonly object uiaGate = new object();',
    '  static readonly Dictionary<long, int> uiaTimeouts = new Dictionary<long, int>();',
    '  static readonly Dictionary<long, DateTime> uiaCooldownUntil = new Dictionary<long, DateTime>();',
    '  static readonly Dictionary<long, RECT> parkedRects = new Dictionary<long, RECT>();',
    '  const int UiaTimeoutLimit = 2;',
    '  const int UiaCooldownMs = 30000;',
    '  const int UiaTimeoutMs = 120;',
    '  const int MaxHungUiaThreads = 4;',
    '  const int UiaWindowLimit = 128;',
    '  static readonly List<long> uiaWindowOrder = new List<long>();',
    '  static int hungUiaThreads = 0;',
    '  sealed class UiaThreadState { public bool done; public bool hung; }',
    '',
    '  static readonly HashSet<long> liveWindows = new HashSet<long>();',
    '  static bool IsWindow(IntPtr h) { return liveWindows.Contains(h.ToInt64()); }',
    '  static IntPtr SetThreadDpiAwarenessContext(IntPtr c) { return IntPtr.Zero; }',
    '  public static int probeWorkCalls = 0;',
    '  static Dictionary<string, object> UiaWork(long hwnd, string op, string refPath, object value, int max) {',
    '    Interlocked.Increment(ref probeWorkCalls);',
    '    if (op == "recover") Thread.Sleep(300);',
    '    if (op == "hang") Thread.Sleep(60000);',
    '    return new Dictionary<string, object>();',
    '  }',
    '',
    PRUNE_SOURCE,
    '',
    TOUCH_SOURCE,
    '',
    DROP_SOURCE,
    '',
    UIA_SOURCE,
    '',
    '  public static void ProbeReset() {',
    '    lock (uiaGate) {',
    '      uiaIdentities.Clear(); uiaTimeouts.Clear(); uiaCooldownUntil.Clear(); parkedRects.Clear(); uiaWindowOrder.Clear(); liveWindows.Clear();',
    '      hungUiaThreads = 0; probeWorkCalls = 0;',
    '    }',
    '  }',
    '  public static void ProbeSeed(long hwnd, bool alive) {',
    '    if (alive) liveWindows.Add(hwnd); else liveWindows.Remove(hwnd);',
    '    uiaIdentities[hwnd] = new Dictionary<string, UiaIdent>();',
    '    uiaTimeouts[hwnd] = 1;',
    '    uiaCooldownUntil[hwnd] = DateTime.UtcNow.AddSeconds(30);',
    '    parkedRects[hwnd] = new RECT();',
    '    if (!uiaWindowOrder.Contains(hwnd)) uiaWindowOrder.Add(hwnd);',
    '  }',
    '  public static string ProbeSnap(long hwnd) {',
    '    return (uiaIdentities.ContainsKey(hwnd) ? "1" : "0") + (uiaTimeouts.ContainsKey(hwnd) ? "1" : "0") + (uiaCooldownUntil.ContainsKey(hwnd) ? "1" : "0") + (parkedRects.ContainsKey(hwnd) ? "1" : "0") + (uiaWindowOrder.Contains(hwnd) ? "1" : "0");',
    '  }',
    '  public static void ProbeTouch(long hwnd) { UiaTouchWindow(hwnd); }',
    '  public static void ProbeLive(long hwnd) { liveWindows.Add(hwnd); }',
    '  public static int ProbeHungCount() { lock (uiaGate) { return hungUiaThreads; } }',
    '',
    '  public static string ProbeRunPrune() {',
    '    var o = new List<string>();',
    '    ProbeReset();',
    '    ProbeSeed(101, true);',
    '    ProbeSeed(102, false);',
    '    ProbeSeed(103, false);',
    '    int removed = PruneStaleWindows();',
    '    o.Add("stale_removed=" + removed);',
    '    o.Add("stale_101=" + ProbeSnap(101));',
    '    o.Add("stale_102=" + ProbeSnap(102));',
    '    o.Add("stale_103=" + ProbeSnap(103));',
    '    o.Add("stale_order=" + uiaWindowOrder.Count);',
    '    ProbeReset();',
    '    for (long h = 1000; h < 1128; h++) ProbeSeed(h, true);',
    '    int at128 = PruneStaleWindows();',
    '    o.Add("at128_removed=" + at128);',
    '    o.Add("at128_count=" + uiaWindowOrder.Count);',
    '    ProbeSeed(1128, true);',
    '    int over = PruneStaleWindows();',
    '    o.Add("over_removed=" + over);',
    '    o.Add("over_count=" + uiaWindowOrder.Count);',
    '    o.Add("over_has_1000=" + (uiaWindowOrder.Contains(1000) ? "1" : "0"));',
    '    o.Add("over_has_1128=" + (uiaWindowOrder.Contains(1128) ? "1" : "0"));',
    '    ProbeReset();',
    '    for (long h = 2000; h < 2128; h++) ProbeSeed(h, true);',
    '    ProbeTouch(2000);',
    '    ProbeSeed(2128, true);',
    '    int lru = PruneStaleWindows();',
    '    o.Add("lru_removed=" + lru);',
    '    o.Add("lru_has_2000=" + (uiaWindowOrder.Contains(2000) ? "1" : "0"));',
    '    o.Add("lru_has_2001=" + (uiaWindowOrder.Contains(2001) ? "1" : "0"));',
    '    o.Add("lru_count=" + uiaWindowOrder.Count);',
    '    return string.Join("\\n", o.ToArray());',
    '  }',
    '',
    '  public static string ProbeRunHung() {',
    '    var o = new List<string>();',
    '    ProbeReset();',
    '    ProbeLive(301);',
    '    try { Uia(301, "recover", null, null, 0); o.Add("recover_threw=0"); } catch (Exception) { o.Add("recover_threw=1"); }',
    '    o.Add("recover_hung=" + ProbeHungCount());',
    '    Thread.Sleep(700);',
    '    o.Add("recover_after_wait=" + ProbeHungCount());',
    '    long[] hs = new long[] { 302, 303, 304, 305 };',
    '    for (int i = 0; i < hs.Length; i++) {',
    '      ProbeLive(hs[i]);',
    '      try { Uia(hs[i], "hang", null, null, 0); } catch (Exception) { }',
    '      o.Add("hung_" + (i + 1) + "=" + ProbeHungCount());',
    '    }',
    '    o.Add("work_after_four=" + probeWorkCalls);',
    '    string capB64 = "";',
    '    try { Uia(306, "hang", null, null, 0); o.Add("cap_threw=0"); }',
    '    catch (Exception ex) { o.Add("cap_threw=1"); capB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(ex.Message)); }',
    '    o.Add("cap_message_b64=" + capB64);',
    '    o.Add("work_after_cap=" + probeWorkCalls);',
    '    o.Add("hung_after_cap=" + ProbeHungCount());',
    '    return string.Join("\\n", o.ToArray());',
    '  }',
    '}',
  ].join('\n');
}

interface ProbeRun { status: number | null; stdout: string; stderr: string; fields: Map<string, string>; }

function parseFields(stdout: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1));
  }
  return fields;
}

function runProbe(): ProbeRun {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-win32leak-'));
  try {
    const scriptPath = join(dir, 'probe.ps1');
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$ProgressPreference = 'SilentlyContinue'",
      "$src = @'",
      buildProbe(),
      "'@",
      'Add-Type -TypeDefinition $src',
      '[Console]::Out.Write([Desk]::ProbeRunPrune())',
      '[Console]::Out.Write([char]10)',
      '[Console]::Out.Write([Desk]::ProbeRunHung())',
    ].join('\n');
    writeFileSync(scriptPath, script, 'utf8');
    const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], { timeout: 180000, encoding: 'utf8' });
    const stdout = String(run.stdout ?? '');
    return { status: run.status, stdout, stderr: String(run.stderr ?? ''), fields: parseFields(stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PROBE = runProbe();
function field(name: string): string {
  const value = PROBE.fields.get(name);
  assert.notEqual(value, undefined, 'missing probe field ' + name + '\nstdout:\n' + PROBE.stdout.slice(0, 2000) + '\nstderr:\n' + PROBE.stderr.slice(0, 1000));
  return value as string;
}

test('win32.ps1 is pure ASCII and keeps the leak-guard surface', () => {
  let nonAscii = 0;
  for (const byte of readFileSync(WIN32_PATH)) if (byte > 127) nonAscii++;
  assert.equal(nonAscii, 0);
  assert.equal(SOURCE.includes('const int MaxHungUiaThreads = 4;'), true);
  assert.equal(SOURCE.includes('const int UiaWindowLimit = 128;'), true);
  for (const name of ['uiaIdentities', 'uiaTimeouts', 'uiaCooldownUntil', 'parkedRects', 'IsWindow', 'UiaWindowLimit'])
    assert.equal(PRUNE_SOURCE.includes(name), true, name);
  assert.equal(UIA_SOURCE.includes('PruneStaleWindows();'), true);
  assert.equal(UIA_SOURCE.includes('hungUiaThreads >= MaxHungUiaThreads'), true);
  assert.equal(UIA_SOURCE.includes('threadState.hung = true'), true);
});

test('GetMatchingBrace skips C# strings, char literals and comments', () => {
  const text = 'before { a = "}"; b = \'{\'; /* } */ // }\n  if (x) { y(); }\n} after';
  const close = GetMatchingBrace(text, text.indexOf('{'));
  assert.equal(text.slice(close, close + 1), '}');
  assert.equal(text.slice(close + 1), ' after');
  assert.equal(text.slice(close).indexOf('{'), -1);
  assert.throws(() => GetMatchingBrace('{', 0), /no matching closing brace/);
});

test('PruneStaleWindows drops all four caches for closed handles and keeps live ones', () => {
  assert.equal(PROBE.status, 0, PROBE.stderr.slice(0, 2000));
  assert.equal(field('stale_removed'), '2');
  assert.equal(field('stale_101'), '11111');
  assert.equal(field('stale_102'), '00000');
  assert.equal(field('stale_103'), '00000');
  assert.equal(field('stale_order'), '1');
});

test('PruneStaleWindows stays at the 128-window boundary, evicts oldest, and refreshes LRU on touch', () => {
  assert.equal(field('at128_removed'), '0');
  assert.equal(field('at128_count'), '128');
  assert.equal(field('over_removed'), '1');
  assert.equal(field('over_count'), '128');
  assert.equal(field('over_has_1000'), '0');
  assert.equal(field('over_has_1128'), '1');
  assert.equal(field('lru_removed'), '1');
  assert.equal(field('lru_has_2000'), '1');
  assert.equal(field('lru_has_2001'), '0');
  assert.equal(field('lru_count'), '128');
});

test('Desk.Uia refuses a new UIA thread after MaxHungUiaThreads with the exact message', () => {
  assert.equal(field('hung_1'), '1');
  assert.equal(field('hung_2'), '2');
  assert.equal(field('hung_3'), '3');
  assert.equal(field('hung_4'), '4');
  assert.equal(field('cap_threw'), '1');
  assert.equal(Buffer.from(field('cap_message_b64'), 'base64').toString('utf8'), HUNG_LIMIT_MESSAGE);
  assert.equal(field('work_after_cap'), '5');
  assert.equal(field('hung_after_cap'), '4');
});

test('a timed-out UIA worker that later returns releases its hung-thread slot', () => {
  assert.equal(field('recover_threw'), '1');
  assert.equal(field('recover_hung'), '1');
  assert.equal(field('recover_after_wait'), '0');
  assert.equal(field('work_after_four'), '5');
});
