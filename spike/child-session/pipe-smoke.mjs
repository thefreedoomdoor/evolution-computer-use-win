#!/usr/bin/env node
// spike/child-session/pipe-smoke.mjs
// Smoke test for the reusable part of a child-session mode: the named-pipe protocol between
// this process and `win32.ps1 -Pipe <name> -Key <key>`.
//
// Safe by default:
//   - Local mode (`node spike/child-session/pipe-smoke.mjs`) only runs read-only `windows` + `cursor`.
//   - Session mode (`--session <id>`) splits privileges the way real Windows requires:
//       1) This Node process runs NON-elevated (medium IL) so its named pipe accepts a medium-IL
//          helper inside the child session, writes a wrapper + job JSON, and waits for `hello`.
//       2) A separate elevated PowerShell runs `launch-in-session.ps1 -JobFile <job>` to put the
//          helper into the child session via a one-shot SYSTEM scheduled task.
//   - Nothing is clicked or typed unless you pass --input-ok with --session.
//
// Usage:
//   node spike/child-session/pipe-smoke.mjs
//   node spike/child-session/pipe-smoke.mjs --session 4 [--input-ok] [--real-input] [--shot-dir artifacts]
//   node spike/child-session/pipe-smoke.mjs --session 4 --launcher spike/child-session/launch-in-session.ps1 [--input-ok]
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const has = name => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
};

if (has('help') || argv.includes('-h')) {
  console.log(`Usage:
  node spike/child-session/pipe-smoke.mjs
  node spike/child-session/pipe-smoke.mjs --session <id> [options]

Options:
  --session <id>     Child session ID (enables two-process medium-IL pipe + job file flow)
  --job-file <path>  Job JSON path for launch-in-session.ps1 -JobFile (default: %TEMP%\\ecu-child-session-job.json)
  --launcher <path>  Optional launcher script to spawn directly (must still be able to elevate/launch)
  --helper <path>    Path to win32.ps1 (default: src/desktop/win32.ps1)
  --input-ok         Run shot-before + input + shot-after + pixel-diff check against --title
  --real-input       With --input-ok, use uia list + rclick + rtype (SendInput) instead of click + type
  --title <text>     Target window title substring (default: "Child Session Spike")
  --text <text>      Text to type in --input-ok mode (default: "spike-ok")
  --shot-dir <dir>   Keep shot-before.png and shot-after.png in <dir> (default: temp files removed on exit)
  --timeout <ms>     Hello timeout in ms (default: 120000 for --session wait, 30000 otherwise)`);
  process.exit(0);
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const helper = path.resolve(opt('helper', path.join(repo, 'src', 'desktop', 'win32.ps1')));
const launcher = opt('launcher', '');
const sessionRaw = opt('session', '');
const targetTitle = opt('title', 'Child Session Spike');
const textToType = opt('text', 'spike-ok');
const inputOk = has('input-ok');
const realInput = has('real-input');
const shotDir = opt('shot-dir', '');
const jobFileArg = opt('job-file', '');

let sessionId = 0;
if (sessionRaw) {
  sessionId = Number(sessionRaw);
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    console.error(`--session must be a positive integer (got "${sessionRaw}")`);
    process.exit(2);
  }
}

const helloTimeoutMs = Number(opt('timeout', sessionId && !launcher ? '120000' : '30000'));
if (!Number.isFinite(helloTimeoutMs) || helloTimeoutMs <= 0) {
  console.error('--timeout must be a positive number of milliseconds');
  process.exit(2);
}
if (launcher && !sessionId) {
  console.error('--launcher needs --session <child session id>');
  process.exit(2);
}
if (!fs.existsSync(helper)) {
  console.error(`helper not found: ${helper}`);
  process.exit(2);
}
if (launcher && !fs.existsSync(path.resolve(launcher))) {
  console.error(`launcher not found: ${path.resolve(launcher)}`);
  process.exit(2);
}
if (realInput && !inputOk) {
  console.error('--real-input requires --input-ok');
  process.exit(2);
}
if (inputOk && !sessionId) {
  console.error('--input-ok is only for the child-session spike (pass --session <id>); refusing in local mode');
  process.exit(2);
}

function isProcessElevated() {
  try {
    execFileSync('net.exe', ['session'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

if (sessionId && isProcessElevated()) {
  console.warn('WARN: this Node process is running elevated (High IL). Windows blocks a medium-IL child-session helper from connecting to a High-IL pipe. Run pipe-smoke.mjs in a normal (non-admin) shell.');
}

const pipeName = `evolution-cu-spike-${crypto.randomBytes(16).toString('hex')}`;
const key = crypto.randomBytes(24).toString('hex');
const psSingleQuote = value => `'${String(value).replace(/'/g, "''")}'`;

let wrapperFile = '';
let jobFile = '';
if (sessionId) {
  wrapperFile = path.join(os.tmpdir(), `ecu-pipe-helper-${process.pid}-${crypto.randomBytes(4).toString('hex')}.ps1`);
  // UTF-8 BOM lets Windows PowerShell 5.1 decode any non-ASCII profile/repo paths cleanly.
  const wrapperBody = `\uFEFF& ${psSingleQuote(helper)} -Pipe ${psSingleQuote(pipeName)} -Key ${psSingleQuote(key)}\r\n`;
  fs.writeFileSync(wrapperFile, wrapperBody, 'utf8');

  jobFile = path.resolve(jobFileArg || path.join(os.tmpdir(), 'ecu-child-session-job.json'));
  fs.mkdirSync(path.dirname(jobFile), { recursive: true });
  fs.writeFileSync(jobFile, JSON.stringify({
    sessionId,
    wrapper: wrapperFile,
    scriptPath: helper,
    workDir: path.dirname(helper),
  }, null, 2), 'utf8');
}

function spawnHelper() {
  if (launcher) {
    return spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.resolve(launcher), '-JobFile', jobFile,
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  if (sessionId) return null;
  return spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', helper, '-Pipe', pipeName, '-Key', key,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function cursorPos() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.Cursor]::Position; "$($p.X),$($p.Y)"'],
      { encoding: 'utf8', timeout: 15000 }).trim();
    return out.split('\n').pop().trim();
  } catch { return 'unknown'; }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let child;
let socket;
let nextId = 1;
let pending = new Map();
let buffer = '';
let connected = false;
let closing = false;

function settleLine(line) {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { console.error('non-JSON line:', line.slice(0, 120)); return; }
  if (typeof message.event === 'string') { console.error('event:', message.event); return; }
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error !== undefined) entry.reject(new Error(String(message.error)));
  else entry.resolve(message.data ?? {});
}

function request(op, args = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!socket || !connected) return reject(new Error('not connected'));
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout waiting for op ${op}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    socket.write(`${JSON.stringify({ id, op, args })}\n`);
  });
}

function removeTempLaunchFiles() {
  if (wrapperFile) { try { fs.rmSync(wrapperFile, { force: true }); } catch { /* ignore */ } }
  if (jobFile) { try { fs.rmSync(jobFile, { force: true }); } catch { /* ignore */ } }
}

function cleanup(code) {
  if (closing) return;
  closing = true;
  clearTimeout(helloDeadline);
  for (const [, entry] of pending) { clearTimeout(entry.timer); entry.reject(new Error('shutdown')); }
  pending = new Map();
  try { socket?.end(); } catch { /* closed */ }
  try { server.close(); } catch { /* closed */ }
  removeTempLaunchFiles();
  setTimeout(() => {
    try { child?.kill(); } catch { /* gone */ }
    process.exit(code);
  }, 300);
}

process.on('SIGINT', () => cleanup(130));
process.on('SIGTERM', () => cleanup(143));

const helloDeadline = setTimeout(() => { console.error('TIMEOUT: no hello on the pipe'); cleanup(1); }, helloTimeoutMs);

const server = net.createServer(sock => {
  if (connected) { sock.destroy(); return; }
  socket = sock;
  let proven = false;
  sock.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (!proven) {
        let hello;
        try { hello = JSON.parse(line).hello; } catch { /* not the helper */ }
        if (hello !== key) { console.error('REJECT: wrong hello key'); sock.destroy(); cleanup(3); return; }
        proven = true; connected = true; clearTimeout(helloDeadline);
        console.log(`OK: pipe hello verified (${sessionId ? `child session ${sessionId}` : 'local session'})`);
        run().then(code => cleanup(code), error => { console.error('FAIL:', error.message); cleanup(1); });
        continue;
      }
      settleLine(line);
    }
  });
  sock.on('error', () => { /* close follows */ });
  sock.on('close', () => { if (connected && !closing) console.error('pipe closed'); });
});

async function run() {
  if (!inputOk) {
    const windows = await request('windows', {});
    const list = Array.isArray(windows.windows) ? windows.windows : [];
    console.log(`OK: helper listed ${list.length} window(s), foreground hwnd=${windows.foreground}`);
    if (list[0]) console.log('  sample:', JSON.stringify(list[0]));
    const cursor = await request('cursor', {});
    console.log('OK: helper cursor =', JSON.stringify(cursor));
    console.log('DONE (read-only). Pass --session <id> --input-ok [--real-input] to verify shot + input inside the child session.');
    return 0;
  }

  let list = [];
  let hit;
  for (let i = 0; i < 15; i++) {
    const windows = await request('windows', {});
    list = Array.isArray(windows.windows) ? windows.windows : [];
    console.log(`try ${i}: windows=${list.length} foreground=${windows.foreground}`);
    hit = list.find(w => String(w.title ?? '').toLowerCase().includes(targetTitle.toLowerCase()));
    if (hit) break;
    await sleep(1500);
  }
  if (!hit) throw new Error(`no window whose title contains "${targetTitle}" in session ${sessionId} (start spike-target.ps1 there first)`);
  console.log('target:', JSON.stringify({ hwnd: hit.hwnd, title: hit.title, width: hit.width, height: hit.height }));

  // Control: sample the main-session cursor twice with no action to separate real user jitter.
  const c0 = cursorPos();
  await sleep(1200);
  const c1 = cursorPos();
  console.log(`control cursor (no action): ${c0} -> ${c1} ${c0 === c1 ? 'same' : 'DIFF (user jitter)'}`);

  const keepShots = Boolean(shotDir);
  if (keepShots) fs.mkdirSync(path.resolve(shotDir), { recursive: true });
  const shotBefore = keepShots
    ? path.resolve(shotDir, 'shot-before.png')
    : path.join(os.tmpdir(), `ecu-spike-before-${process.pid}.png`);
  const shotAfter = keepShots
    ? path.resolve(shotDir, 'shot-after.png')
    : path.join(os.tmpdir(), `ecu-spike-after-${process.pid}.png`);
  try { fs.rmSync(shotBefore, { force: true }); fs.rmSync(shotAfter, { force: true }); } catch { /* ignore */ }

  try {
    const beforeShot = await request('shot', { hwnd: hit.hwnd, file: shotBefore, edge: 1024, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 });
    const beforeBytes = fs.existsSync(shotBefore) ? fs.statSync(shotBefore).size : 0;
    console.log('OK: shot-before', JSON.stringify({ width: beforeShot.width, height: beforeShot.height, clientWidth: beforeShot.clientWidth, clientHeight: beforeShot.clientHeight, bytes: beforeBytes }));
    if (beforeBytes <= 0) throw new Error('shot-before produced empty output');

    const cursorBefore = cursorPos();
    if (realInput) {
      const uia = await request('uia', { hwnd: hit.hwnd, op: 'list', max: 50 });
      const rows = Array.isArray(uia.elements) ? uia.elements : [];
      const edit = rows.find(r => r.role === 'Edit' && Number(r.width) > 0 && Number(r.height) > 0);
      if (!edit) throw new Error('no Edit control with bounds found via uia list for --real-input');
      const rx = Math.round(Number(edit.x) + Number(edit.width) / 2);
      const ry = Math.round(Number(edit.y) + Number(edit.height) / 2);
      await request('rclick', { x: rx, y: ry, right: false, count: 1, hold: 0 });
      console.log(`OK: rclick (${rx},${ry}) sent inside child session via SendInput`);
      const afterClick = cursorPos();
      console.log(`main-session cursor right after rclick: before=${cursorBefore} after=${afterClick} ${cursorBefore === afterClick ? 'UNCHANGED (good)' : 'DIFF (check jitter)'}`);
      await request('rtype', { text: textToType, delay: 8 });
      console.log('OK: rtype sent inside child session via SendInput');
    } else {
      const cx = Math.round(Number(hit.width || 200) / 2);
      const cy = Math.round(Number(hit.height || 120) / 2);
      await request('click', { hwnd: hit.hwnd, x: cx, y: cy, right: false, count: 1, hold: 0 });
      console.log(`OK: click (${cx},${cy}) posted inside child session`);
      const afterClick = cursorPos();
      console.log(`main-session cursor right after click: before=${cursorBefore} after=${afterClick} ${cursorBefore === afterClick ? 'UNCHANGED (good)' : 'DIFF (check jitter)'}`);
      await request('type', { hwnd: hit.hwnd, text: textToType, delay: 0 });
      console.log('OK: type posted inside child session');
    }

    await sleep(150);
    const afterShot = await request('shot', { hwnd: hit.hwnd, file: shotAfter, edge: 1024, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 });
    const afterBytes = fs.existsSync(shotAfter) ? fs.statSync(shotAfter).size : 0;
    console.log('OK: shot-after', JSON.stringify({ width: afterShot.width, height: afterShot.height, bytes: afterBytes }));
    if (afterBytes <= 0) throw new Error('shot-after produced empty output');

    const identical = Buffer.compare(fs.readFileSync(shotBefore), fs.readFileSync(shotAfter)) === 0;
    console.log('shots changed?', identical ? 'SAME (input had no visible effect)' : 'DIFFERENT (UI changed -> input landed in child session)');
    if (identical) throw new Error('before/after screenshots are identical; input had no visible effect');

    const cursorAfter = cursorPos();
    console.log(`main-session cursor after actions: before=${cursorBefore} after=${cursorAfter} ${cursorBefore === cursorAfter ? 'UNCHANGED (good)' : 'DIFF (check user jitter)'}`);
    return 0;
  } finally {
    if (!keepShots) {
      try { fs.rmSync(shotBefore, { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(shotAfter, { force: true }); } catch { /* ignore */ }
    }
  }
}

server.on('error', error => { console.error('pipe server error:', error.message); cleanup(1); });
server.listen(`\\\\.\\pipe\\${pipeName}`, () => {
  const modeLabel = launcher
    ? `session ${sessionId} via ${path.basename(launcher)}`
    : sessionId
      ? `session ${sessionId} (two-process medium-IL pipe)`
      : 'local session';
  console.log(`listening on \\\\.\\pipe\\${pipeName} (${modeLabel})...`);

  if (sessionId && !launcher) {
    console.log(`job written: ${jobFile}`);
    console.log('Run in an elevated (Administrator) PowerShell:');
    console.log(`  powershell -ExecutionPolicy Bypass -File spike\\child-session\\launch-in-session.ps1 -JobFile "${jobFile}"`);
    const timeoutLabel = helloTimeoutMs >= 1000 ? `${Math.round(helloTimeoutMs / 1000)}s` : `${helloTimeoutMs}ms`;
    console.log(`Waiting up to ${timeoutLabel} for helper hello...`);
    return;
  }

  child = spawnHelper();
  if (!child) return;
  child.stdout?.on('data', chunk => { const text = chunk.toString('utf8').trim(); if (text) console.log('[launcher]', text); });
  child.stderr?.on('data', chunk => { const text = chunk.toString('utf8').trim(); if (text) console.error('[helper/launcher stderr]', text.slice(0, 400)); });
  child.on('error', error => { console.error('spawn failed:', error.message); cleanup(1); });
  child.on('exit', (code, signal) => {
    if (!connected && !closing) { console.error(`launcher/helper exited before hello: code=${code} signal=${signal}`); cleanup(1); }
  });
});
