// tests/desktopOcrHelper.test.ts
// src/desktop/win32.ps1 has two ops beyond window input: `ocr` runs Windows' own WinRT OCR over a PNG's pixels,
// and `winstate` returns a window's fresh identity and geometry so a caller can refuse a stale binding. The static
// checks pin the WinRT surface and error codes; the behavioural check drives the real helper over its stdin/stdout
// pipe against a PNG this test draws itself, and accepts only a real OCR result or an explicit unavailable code.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(new URL('../src/desktop/win32.ps1', import.meta.url));
const win = { skip: process.platform !== 'win32' ? 'Windows only' : false };

interface HelperReply { id?: number | null; data?: Record<string, unknown>; error?: string; }
interface Waiting { resolve: (reply: HelperReply) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; }
interface HelperSession { send: (id: number, op: string, args: Record<string, unknown>, timeoutMs: number) => Promise<HelperReply>; stop: () => Promise<void>; }

test('win32.ps1 exposes ocr and winstate in Run and keeps the WinRT OCR surface', () => {
  const bytes = readFileSync(HELPER);
  const source = readFileSync(HELPER, 'utf8');
  assert.equal(bytes.some((byte) => byte > 127), false, 'win32.ps1 must stay pure ASCII');
  assert.equal(bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF, false, 'win32.ps1 must have no UTF-8 BOM');
  const runStart = source.indexOf('function Run($op, $a) {');
  assert.notEqual(runStart, -1, 'Run must exist in win32.ps1');
  const runText = source.slice(runStart);
  assert.match(runText, /'ocr' \{ return Ocr \$a \}/);
  assert.match(runText, /'winstate' \{ return WinState \$a \}/);
  assert.ok(source.includes('Windows.Media.Ocr.OcrEngine'), 'the OCR engine must be Windows.Media.Ocr.OcrEngine');
  assert.ok(source.includes('TryCreateFromUserProfileLanguages'), 'user profile OCR languages are tried first');
  assert.ok(source.includes('TryCreateFromLanguage'), 'explicit OCR languages are the fallback');
  assert.ok(source.includes('OCR_NO_LANGUAGE_PACK'), 'missing language pack has its own code');
  assert.ok(source.includes('OCR_UNAVAILABLE'), 'other WinRT failures have their own code');
});

function drawTextPng(png: string): void {
  const script = [
    'Add-Type -AssemblyName System.Drawing',
    '$bmp = New-Object System.Drawing.Bitmap 560,160',
    '$g = [System.Drawing.Graphics]::FromImage($bmp)',
    '$g.Clear([System.Drawing.Color]::White)',
    "$font = New-Object System.Drawing.Font('Arial', 36)",
    "$g.DrawString('Hello OCR 12345', $font, [System.Drawing.Brushes]::Black, 20, 40)",
    '$g.Dispose()',
    '$bmp.Save($env:EVOCU_OCR_TEST_PNG, [System.Drawing.Imaging.ImageFormat]::Png)',
    '$bmp.Dispose()',
  ].join('; ');
  const drawn = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, EVOCU_OCR_TEST_PNG: png },
  });
  assert.equal(drawn.error, undefined, `drawing the PNG failed to start: ${drawn.error?.message ?? ''}`);
  assert.equal(drawn.status, 0, `drawing the PNG exited ${drawn.status}.\nstdout:\n${drawn.stdout}\nstderr:\n${drawn.stderr}`);
}

function startHelper(): HelperSession {
  const child: ChildProcessWithoutNullStreams = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER,
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '';
  let stderr = '';
  let buffer = '';
  const pending = new Map<number, Waiting>();
  const failAll = (error: Error): void => {
    for (const [id, waiting] of pending) { clearTimeout(waiting.timer); pending.delete(id); waiting.reject(error); }
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    buffer += chunk;
    let end = buffer.indexOf('\n');
    while (end >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      if (line.trim()) {
        try {
          const reply = JSON.parse(line) as HelperReply;
          if (typeof reply.id === 'number') {
            const waiting = pending.get(reply.id);
            if (waiting) {
              clearTimeout(waiting.timer);
              pending.delete(reply.id);
              waiting.resolve(reply);
            }
          }
        } catch {
          // Anything that is not a JSON reply is not this test's answer.
        }
      }
      end = buffer.indexOf('\n');
    }
  });
  child.once('error', (error) => failAll(error));
  child.once('exit', (code) => failAll(new Error(`the helper exited (${code}) before answering.\nstderr:\n${stderr}`)));
  const send = (id: number, op: string, args: Record<string, unknown>, timeoutMs: number): Promise<HelperReply> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`request ${id} (${op}) timed out after ${timeoutMs} ms.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, op, args }) + '\n', (error) => {
      if (error) {
        const waiting = pending.get(id);
        if (waiting) { clearTimeout(waiting.timer); pending.delete(id); waiting.reject(error); }
      }
    });
  });
  const stop = async (): Promise<void> => {
    failAll(new Error('the helper was stopped'));
    try { child.stdin.end(); } catch { /* already closed */ }
    if (child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => { if (settled) return; settled = true; resolve(); };
      const killTimer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        setTimeout(finish, 1000);
      }, 2000);
      child.once('exit', () => { clearTimeout(killTimer); finish(); });
    });
  };
  return { send, stop };
}

test('the real helper runs OCR on a PNG and reports winstate for a missing window', { ...win, timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-ocr-'));
  const png = join(dir, 'text.png');
  const helper = startHelper();
  try {
    drawTextPng(png);
    const ocr = await helper.send(1, 'ocr', { file: png }, 45000);
    assert.equal(ocr.error, undefined, `ocr must not throw: ${ocr.error ?? ''}`);
    assert.notEqual(ocr.data, undefined, 'ocr must return a data object');
    const result = ocr.data as Record<string, unknown>;
    assert.equal(typeof result.available, 'boolean', 'available must be a boolean');
    if (result.available === true) {
      assert.equal(result.engine, 'winrt-ocr');
      assert.equal(typeof result.language, 'string');
      assert.ok(String(result.language).length > 0, 'the chosen engine names its language');
      assert.equal(result.width, 560);
      assert.equal(result.height, 160);
      assert.equal(Array.isArray(result.lines), true, 'lines must be an array');
      const lines = result.lines as Record<string, unknown>[];
      assert.ok(lines.length > 0, 'the drawn image has text, so OCR must find at least one line');
      for (const line of lines) {
        assert.equal(typeof line.text, 'string');
        assert.ok(String(line.text).length > 0, 'a recognized line has text');
        for (const key of ['x', 'y', 'w', 'h']) assert.equal(Number.isInteger(line[key]), true, `line ${key} must be an integer pixel`);
        assert.equal(Array.isArray(line.words), true, 'line words must be an array');
        const words = line.words as Record<string, unknown>[];
        assert.ok(words.length > 0, 'a recognized line has words');
        for (const word of words) {
          assert.equal(typeof word.text, 'string');
          assert.ok(String(word.text).length > 0, 'a recognized word has text');
          for (const key of ['x', 'y', 'w', 'h']) assert.equal(Number.isInteger(word[key]), true, `word ${key} must be an integer pixel`);
        }
      }
      const text = lines.map((line) => String(line.text)).join(' ');
      assert.match(text, /[A-Za-z0-9]/, `recognized text should carry the drawn glyphs, got: ${text}`);
    } else {
      assert.equal(result.available, false);
      assert.ok(result.code === 'OCR_NO_LANGUAGE_PACK' || result.code === 'OCR_UNAVAILABLE', `unexpected unavailable code: ${String(result.code)}`);
      assert.equal(typeof result.detail, 'string', 'unavailable must say why');
    }

    const missing = await helper.send(2, 'ocr', { file: join(dir, 'missing.png') }, 15000);
    assert.equal(missing.data, undefined, 'a missing image must not return OCR data');
    assert.equal(typeof missing.error, 'string');
    assert.match(String(missing.error), /OCR_FILE_MISSING/);

    const zero = await helper.send(3, 'winstate', { hwnd: 0 }, 15000);
    assert.equal(zero.error, undefined, `winstate must not throw: ${zero.error ?? ''}`);
    assert.equal((zero.data as Record<string, unknown>).hwnd, 0);

    const gone = await helper.send(4, 'winstate', { hwnd: 2147483000 }, 15000);
    assert.equal(gone.error, undefined, `winstate must not throw for a dead window: ${gone.error ?? ''}`);
    assert.equal((gone.data as Record<string, unknown>).hwnd, 0);
  } finally {
    await helper.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
