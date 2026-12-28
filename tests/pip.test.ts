// tests/pip.test.ts
// M3: PiP thumbnail floating window config, persistence, capture exclusion, IsIconic fallback,
// capsule button separation, and zero-extra-capture forwarding from already-captured frames.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_APPEARANCE, forgetAppearance, parseAppearance, readAppearance, writePipEnabled } from '../src/appearance.ts';
import { createComputerUse } from '../src/index.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WIN32 = readFileSync(join(ROOT, 'src', 'desktop', 'win32.ps1'), 'utf8');

test('appearance pip defaults to disabled and clamps bounds safely', () => {
  const def = parseAppearance({});
  assert.deepEqual(def.pip, DEFAULT_APPEARANCE.pip);
  assert.equal(def.pip.enabled, false);

  const clamped = parseAppearance({ pip: { enabled: true, width: 9999, height: 10, opacity: 5, position: 'center' } });
  assert.deepEqual(clamped.pip, { enabled: true, width: 640, height: 100, opacity: 20, position: 'bottom-right' });
});

test('writePipEnabled persists toggle without clobbering other appearance sections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-pip-'));
  const file = join(dir, 'appearance.json');
  const prev = process.env.EVOCU_APPEARANCE_FILE;
  process.env.EVOCU_APPEARANCE_FILE = file;
  try {
    writeFileSync(file, JSON.stringify({ banner: { text: 'CUSTOM{app}' } }), 'utf8');
    forgetAppearance();
    const on = writePipEnabled(true);
    assert.equal(on.enabled, true);
    assert.equal(readAppearance().banner.text, 'CUSTOM{app}');
    assert.equal(readAppearance().pip.enabled, true);

    const off = writePipEnabled(false);
    assert.equal(off.enabled, false);
    assert.equal(readAppearance().banner.text, 'CUSTOM{app}');
    assert.equal(readAppearance().pip.enabled, false);
  } finally {
    if (prev === undefined) delete process.env.EVOCU_APPEARANCE_FILE;
    else process.env.EVOCU_APPEARANCE_FILE = prev;
    forgetAppearance();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('win32.ps1 PiP implementation keeps capture exclusion, IsIconic fallback, fading marker, and separated Stop button', () => {
  // Capsule button separation: PiP on the left, Stop on the right.
  assert.ok(WIN32.includes('else if (pipButton.Contains(e.Location)) TogglePip();'));
  assert.ok(WIN32.includes('var pipRect = new RectangleF(body.X + H(5), body.Y + H(6), pipBtnW, height - H(12));'));
  assert.ok(WIN32.includes('var pill = new RectangleF(body.Right - H(5) - buttonWidth, body.Y + H(5), buttonWidth, height - H(10));'));
  assert.ok(WIN32.includes('Emit("{\\"event\\":\\"pip\\",\\"enabled\\":" + (pipEnabled ? "true" : "false") + "}");'));

  // Capture exclusion and DWM transition disable for anti-recursion.
  assert.ok(WIN32.includes('DisableTransitions(pipForm.Handle);'));
  assert.ok(WIN32.includes('pipCaptureExcluded = SetWindowDisplayAffinity(pipForm.Handle, 0x11);'));
  assert.ok(WIN32.includes('hidPip = pipForm != null && pipForm.Visible;'));
  assert.ok(WIN32.includes('if (hidPip && pipForm != null) pipForm.Show();'));

  // DwmRegisterThumbnail zero-copy path with IsIconic fallback to latest PNG + 500ms fading ring.
  assert.ok(WIN32.includes('bool canDwm = target != IntPtr.Zero && IsWindow(target) && IsWindowVisible(target) && !IsIconic(target);'));
  assert.ok(WIN32.includes('DwmRegisterThumbnail(pipForm.Handle, target, out thumb)'));
  assert.ok(WIN32.includes('bool animating = pipHasClick && age >= 0 && age < 500;'));

  // Status exposes PiP fields.
  assert.ok(WIN32.includes('h["pipEnabled"] = pipEnabled;'));
  assert.ok(WIN32.includes('h["pipVisible"] = pipForm != null && pipForm.Visible;'));
  assert.ok(WIN32.includes('h["pipMode"] = pipMode;'));
  assert.ok(WIN32.includes('h["pipCaptureExcluded"] = pipCaptureExcluded;'));
});

test('computer persists capsule pip event and forwards already-captured frames only when pip is enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-pip-cu-'));
  const file = join(dir, 'appearance.json');
  const prev = process.env.EVOCU_APPEARANCE_FILE;
  process.env.EVOCU_APPEARANCE_FILE = file;
  forgetAppearance();
  const calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  let emit: ((name: string, payload?: Record<string, unknown>) => void) | undefined;
  const fakeBrowser = {
    run: async () => Buffer.from('png'),
    scratch: async () => '',
    show: async () => {},
    status: () => ({ state: 'stopped' as const, binary: null }),
    stop() {},
  };
  try {
    const cu = createComputerUse({
      dataDir: dir,
      browser: fakeBrowser as never,
      platform: 'win32',
      inbox: false,
      desktopDriver: (listen) => {
        emit = listen;
        return {
          running: () => true,
          stop() {},
          call: async (op, args = {}) => {
            calls.push({ op, args });
            if (op === 'windows') return { windows: [{ hwnd: 10, owner: 0, pid: 1, exe: 'Notepad', title: 'Note', minimized: false, width: 800, height: 600 }], foreground: 10 };
            if (op === 'shot') { writeFileSync(String(args.file), Buffer.from('fake-png')); return { width: 800, height: 600, clientWidth: 800, clientHeight: 600 }; }
            return {};
          },
        };
      },
    });
    cu.setDesktop(true);
    await cu.call('desktop', { action: 'open', app: 'Note' });
    await cu.call('desktop', { action: 'shot' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.filter((c) => c.op === 'pip').length, 0, 'disabled pip sends no extra pip commands');

    emit!('pip', { enabled: true });
    assert.equal(readAppearance().pip.enabled, true);

    await cu.call('desktop', { action: 'shot' });
    await new Promise((r) => setTimeout(r, 20));
    const pipCalls = calls.filter((c) => c.op === 'pip');
    assert.equal(pipCalls.length, 1);
    assert.equal(pipCalls[0]!.args.enabled, true);
    assert.equal(typeof pipCalls[0]!.args.image, 'string');
    cu.stop();
  } finally {
    if (prev === undefined) delete process.env.EVOCU_APPEARANCE_FILE;
    else process.env.EVOCU_APPEARANCE_FILE = prev;
    forgetAppearance();
    rmSync(dir, { recursive: true, force: true });
  }
});
