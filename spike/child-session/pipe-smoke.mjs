#!/usr/bin/env node
// spike/child-session/pipe-smoke.mjs
// Smoke test for the reusable part of a child-session mode: the named-pipe protocol between
// this process and `win32.ps1 -Pipe <name> -Key <key>`.
//
// Safe by default: it only runs read-only operations (`windows`, `cursor`). Nothing is clicked
// or typed unless you pass --input-ok (intended for a disposable VM, targeting a test window
// inside the child session).
//
// Usage:
//   node spike/child-session/pipe-smoke.mjs
//       Local mode: spawn win32.ps1 -Pipe directly in this session and check the handshake.
//   node spike/child-session/pipe-smoke.mjs --session 2 \
//        --launcher spike/child-session/launch-in-session.ps1 [--input-ok] [--title "Child Session Spike"]
//       Session mode: run launch-in-session.ps1 (from an elevated shell) to start win32.ps1 -Pipe
//       inside the child session, then talk to it over the same pipe.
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

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const helper = path.resolve(opt('helper', path.join(repo, 'src', 'desktop', 'win32.ps1')));
const launcher = opt('launcher', '');
const sessionId = opt('session', '');
const targetTitle = opt('title', 'Child Session Spike');
const inputOk = has('input-ok');
const helloTimeoutMs = Number(opt('timeout', '30000'));

if (launcher && !sessionId) {
  console.error('--launcher needs --session <child session id>');
  process.exit(2);
}
if (!fs.existsSync(helper)) {
  console.error(`helper not found: ${helper}`);
  process.exit(2);
}
if (inputOk && !launcher) {
  console.error('--input-ok is only for the session spike (use --launcher + --session); refusing in local mode');
  process.exit(2);
}

const pipeName = `evolution-cu-spike-${crypto.randomBytes(16).toString('hex')}`;
const key = crypto.randomBytes(24).toString('hex');

function spawnHelper() {
  if (launcher) {
    // launch-in-session.ps1 runs as Administrator: it creates a one-shot SYSTEM task that starts
    // `helper -Pipe <pipe> -Key <key>` inside the child session. No-space paths avoid schtasks /TR quirks.
    const scriptArgs = `-Pipe ${pipeName} -Key ${key}`;
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve(launcher),
      '-SessionId', String(sessionId), '-ScriptPath', helper, '-ScriptArgs', scriptArgs];
    return spawn('powershell.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper,
    '-Pipe', pipeName, '-Key', key], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function cursorPos() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.Cursor]::Position; "$($p.X),$($p.Y)"'],
      { encoding: 'utf8', timeout: 15000 }).trim();
    return out.split('\n').pop().trim();
  } catch { return 'unknown'; }
}

let child;
let socket;
let nextId = 1;
let pending = new Map();
let buffer = '';
let connected = false;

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

function cleanup(code) {
  for (const [, entry] of pending) { clearTimeout(entry.timer); entry.reject(new Error('shutdown')); }
  pending = new Map();
  try { socket?.end(); } catch { /* closed */ }
  setTimeout(() => { try { child?.kill(); } catch { /* gone */ } process.exit(code); }, 300);
}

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
        console.log('OK: pipe hello verified (key matched)');
        run().then(code => cleanup(code), error => { console.error('FAIL:', error.message); cleanup(1); });
        continue;
      }
      settleLine(line);
    }
  });
  sock.on('error', () => { /* close follows */ });
  sock.on('close', () => { if (connected) console.error('pipe closed'); });
});

async function run() {
  const windows = await request('windows', {});
  const list = Array.isArray(windows.windows) ? windows.windows : [];
  console.log(`OK: helper listed ${list.length} window(s), foreground hwnd=${windows.foreground}`);
  if (list[0]) console.log('  sample:', JSON.stringify(list[0]));

  if (!inputOk) {
    const cursor = await request('cursor', {});
    console.log('OK: helper cursor =', JSON.stringify(cursor));
    console.log('DONE (read-only). Use --input-ok with --launcher inside a disposable VM for shot/click/type.');
    return 0;
  }

  const hit = list.find(w => String(w.title ?? '').toLowerCase().includes(targetTitle.toLowerCase()));
  if (!hit) throw new Error(`no window whose title contains "${targetTitle}" in this session (start spike-target.ps1 there first)`);
  console.log('target:', JSON.stringify({ hwnd: hit.hwnd, title: hit.title, width: hit.width, height: hit.height }));
  const cursorBefore = cursorPos();
  const file = path.join(os.tmpdir(), `ecu-spike-${process.pid}.png`);
  try {
    const shot = await request('shot', { hwnd: hit.hwnd, file, edge: 1024, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 });
    console.log('OK: shot', JSON.stringify({ width: shot.width, height: shot.height, clientWidth: shot.clientWidth, clientHeight: shot.clientHeight, bytes: fs.existsSync(file) ? fs.statSync(file).size : 0 }));
  } finally { try { fs.rmSync(file, { force: true }); } catch { /* ignore */ } }
  const cx = Math.round(Number(hit.width || 200) / 2), cy = Math.round(Number(hit.height || 120) / 2);
  await request('click', { hwnd: hit.hwnd, x: cx, y: cy, right: false, count: 1, hold: 0 });
  console.log(`OK: click (${cx},${cy}) posted inside the child session`);
  await request('type', { hwnd: hit.hwnd, text: 'spike', delay: 0 });
  console.log('OK: type posted inside the child session');
  const cursorAfter = cursorPos();
  console.log(`main-session cursor before=${cursorBefore} after=${cursorAfter} ${cursorBefore === cursorAfter ? 'UNCHANGED (good)' : 'CHANGED (check)'}`);
  return 0;
}

server.on('error', error => { console.error('pipe server error:', error.message); cleanup(1); });
server.listen(`\\\\.\\pipe\\${pipeName}`, () => {
  console.log(`listening on pipe ${pipeName}; spawning helper (${launcher ? `session ${sessionId}` : 'local session'})...`);
  child = spawnHelper();
  child.stderr.on('data', chunk => { const text = chunk.toString('utf8'); if (text.trim()) console.error('[helper stderr]', text.trim().slice(0, 400)); });
  child.on('error', error => { console.error('spawn failed:', error.message); cleanup(1); });
  child.on('exit', (code, signal) => {
    if (!connected) { console.error(`helper exited before hello: code=${code} signal=${signal}`); cleanup(1); }
  });
});
