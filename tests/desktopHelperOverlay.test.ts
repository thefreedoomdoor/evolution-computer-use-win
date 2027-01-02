// tests/desktopHelperOverlay.test.ts
// v0.9 visual grounding helper surface in src/desktop/win32.ps1: the monitors op (physical virtual-desktop pixels,
// shcore DPI with a 96 fallback), the shot/screen overlay/marks/grid parameters drawn by [Desk]::Render before saving,
// the screen monitor selector, and the window shot client origin. All offline: the C# block is compiled from the
// production source, the helper only answers read-only requests, and no real mouse, keyboard or window is touched.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(new URL('../src/desktop/win32.ps1', import.meta.url));
const win = { skip: process.platform !== 'win32' ? 'Windows only' : false };
const PS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

test('win32.ps1 is pure ASCII without BOM and exposes the v0.9 helper surface', () => {
  const bytes = readFileSync(HELPER);
  assert.equal(bytes.some(byte => byte > 127), false, 'win32.ps1 must stay pure ASCII');
  assert.equal(bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF, false, 'win32.ps1 must have no UTF-8 BOM');
  const source = bytes.toString('utf8');
  // Monitors: Per-Monitor V2 with the documented fallback, EnumDisplayMonitors/GetMonitorInfoW/GetDpiForMonitor.
  assert.match(source, /SetProcessDpiAwarenessContext\(PER_MONITOR\)/);
  assert.match(source, /SetProcessDpiAwareness\(2\)/);
  assert.match(source, /EnumDisplayMonitors\(/);
  assert.match(source, /GetMonitorInfoW\(/);
  assert.match(source, /GetDpiForMonitor\(/);
  assert.match(source, /public static DeskMonitors Monitors\(\)/);
  assert.match(source, /'monitors' \{ return \[Desk\]::Monitors\(\) \}/);
  // Overlay parameters on both screenshot ops.
  assert.match(source, /public static DeskShot Shot\(long hwnd, string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, string overlay, DeskMark\[\] marks, string grid\)/);
  assert.match(source, /public static DeskShot Screen\(string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, string overlay, DeskMark\[\] marks, string grid, string monitor\)/);
  assert.match(source, /static void Overlay\(Graphics g, int width, int height, string overlay, DeskMark\[\] marks, string grid\)/);
  assert.match(source, /spec == \"12x8\"/);
  assert.match(source, /spec == \"8x6\"/);
  assert.match(source, /spec == \"6x6\"/);
  // Window shot records the client origin; screen keeps left/top as the captured bitmap's virtual-desktop origin.
  assert.match(source, /ClientToScreen\(window, ref origin\)/);
  assert.match(source, /left = target\.x; top = target\.y; width = target\.w; height = target\.h;/);
  // Foreground real input keeps the virtual-desktop 0..65535 normalization (ABSOLUTE|VIRTUALDESK).
  assert.match(source, /flags = 0x0001 \| 0x8000 \| 0x4000/);
  assert.match(source, /GetSystemMetrics\(76\), top = GetSystemMetrics\(77\), width = GetSystemMetrics\(78\), height = GetSystemMetrics\(79\)/);
});

interface HelperReply { id?: number; data?: Record<string, unknown>; error?: string }

test('helper monitors op returns physical virtual-desktop monitors, primary id and DPI scale', win, () => {
  const run = spawnSync('powershell.exe', [...PS, '-File', HELPER], {
    input: '{"id":1,"op":"monitors","args":{}}\n',
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, run.stderr);
  const line = run.stdout.trim().split(/\r?\n/).filter(Boolean)[0]!;
  const reply = JSON.parse(line) as HelperReply;
  assert.equal(reply.id, 1);
  assert.equal(reply.error, undefined, String(reply.error));
  const data = reply.data as {
    monitors: Array<{ id: number; deviceName: string; primary: boolean; x: number; y: number; w: number; h: number; dpiX: number; dpiY: number; scale: number }>;
    primary: number;
    virtual: { x: number; y: number; w: number; h: number };
  };
  assert.ok(Array.isArray(data.monitors) && data.monitors.length >= 1, 'at least one monitor');
  const ids = data.monitors.map(m => m.id);
  assert.equal(new Set(ids).size, ids.length, 'monitor ids are unique');
  assert.ok(ids.every(id => Number.isInteger(id) && id >= 1), 'ids are positive integers');
  const primary = data.monitors.filter(m => m.primary === true);
  assert.equal(primary.length, 1, 'exactly one primary monitor');
  assert.equal(primary[0]!.id, data.primary, 'primary field names the primary monitor id');
  assert.equal(data.primary, 1, 'primary is always id 1');
  for (const m of data.monitors) {
    assert.equal(typeof m.deviceName, 'string');
    assert.ok(m.deviceName.length > 0, 'device name is present');
    assert.ok(Number.isInteger(m.x) && Number.isInteger(m.y) && m.w > 0 && m.h > 0, 'physical pixel bounds');
    assert.ok(m.dpiX > 0 && m.dpiY > 0, 'DPI positive');
    assert.equal(m.scale, Math.round((m.dpiX / 96) * 10000) / 10000, 'scale = dpiX / 96');
  }
  assert.ok(data.virtual.w > 0 && data.virtual.h > 0, 'virtual desktop has a size');
  for (const m of data.monitors) {
    assert.ok(m.x >= data.virtual.x && m.y >= data.virtual.y, 'monitor inside virtual desktop origin');
    assert.ok(m.x + m.w <= data.virtual.x + data.virtual.w && m.y + m.h <= data.virtual.y + data.virtual.h, 'monitor inside virtual desktop extent');
  }
});

test('helper screen op rejects an unknown monitor before capturing and writes no file', win, () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-screen-mon-'));
  try {
    const file = join(dir, 'never.png');
    const requests = [
      JSON.stringify({ id: 1, op: 'screen', args: { file, monitor: '99', edge: 1280, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 } }),
      JSON.stringify({ id: 2, op: 'screen', args: { file, monitor: 'bogus', edge: 1280, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 } }),
    ].join('\n') + '\n';
    const run = spawnSync('powershell.exe', [...PS, '-File', HELPER], { input: requests, encoding: 'utf8', timeout: 120000 });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 0, run.stderr);
    const replies = run.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as HelperReply);
    assert.equal(replies.length, 2, run.stdout);
    assert.match(String(replies[0]!.error), /unknown monitor 99/);
    assert.match(String(replies[1]!.error), /monitor must be all, primary or a monitor id/);
    assert.equal(existsSync(file), false, 'a refused monitor selector never captures a picture');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ShotMarks accepts a JSON string or an array and builds DeskMark objects', win, () => {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$text = [IO.File]::ReadAllText($env:EVOCU_HELPER)",
    "$m = [regex]::Match($text, '(?ms)^function ShotMarks\\(\\$raw\\) \\{.*?^\\}')",
    "if (-not $m.Success) { throw 'ShotMarks not found' }",
    "Add-Type -TypeDefinition 'public class DeskMark { public int id { get; set; } public double x { get; set; } public double y { get; set; } public double w { get; set; } public double h { get; set; } public string label { get; set; } }'",
    "Invoke-Expression $m.Value",
    "$fromString = ShotMarks '[{\"id\":3,\"x\":10,\"y\":20,\"w\":30,\"h\":40,\"label\":\"[3]\"},{\"id\":4,\"x\":50,\"y\":60,\"w\":70,\"h\":80}]'",
    "$fromArray = ShotMarks @([pscustomobject]@{ id = 5; x = 1; y = 2; w = 3; h = 4; label = '' })",
    "$none = ShotMarks ''",
    "$null0 = ShotMarks $null",
    "if ($fromString.Length -ne 2) { throw ('string marks length ' + $fromString.Length) }",
    "if ($fromString[0].id -ne 3 -or $fromString[0].x -ne 10 -or $fromString[0].w -ne 30 -or $fromString[0].label -ne '[3]') { throw 'first mark fields wrong' }",
    "if ($fromString[1].label -ne '') { throw 'missing label must be empty' }",
    "if ($fromArray.Length -ne 1 -or $fromArray[0].id -ne 5 -or $fromArray[0].h -ne 4) { throw 'array marks wrong' }",
    "if ($none.Length -ne 0 -or $null0.Length -ne 0) { throw 'empty marks must be empty' }",
    "Write-Output 'SHOTMARKS_OK'",
  ].join('\n');
  const run = spawnSync('powershell.exe', [...PS, '-Command', script], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, EVOCU_HELPER: HELPER },
  });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /SHOTMARKS_OK/);
});

test('Render draws som marks and 12x8/8x6/6x6 grids on the saved picture without changing its size', win, () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-overlay-'));
  try {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$lines = [IO.File]::ReadAllLines($env:EVOCU_HELPER)",
      "$start = -1",
      "for ($i = 0; $i -lt $lines.Length; $i++) { if ($lines[$i].StartsWith('$win32Source = @')) { $start = $i; break } }",
      "if ($start -lt 0) { throw 'source block start not found' }",
      "$end = -1",
      "for ($i = $start + 1; $i -lt $lines.Length; $i++) { if ($lines[$i] -eq \"'@\") { $end = $i; break } }",
      "if ($end -le $start) { throw 'source block end not found' }",
      "$src = ($lines[($start + 1)..($end - 1)] -join \"`n\")",
      "Add-Type -ReferencedAssemblies System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase, Accessibility -TypeDefinition $src",
      "$render = [Desk].GetMethod('Render', [System.Reflection.BindingFlags]'NonPublic,Static')",
      "if ($null -eq $render) { throw 'Render not found' }",
      "function New-Full([int]$w, [int]$h) {",
      "  $b = New-Object System.Drawing.Bitmap $w, $h",
      "  $g = [System.Drawing.Graphics]::FromImage($b); $g.Clear([System.Drawing.Color]::FromArgb(30, 60, 90)); $g.Dispose()",
      "  return $b",
      "}",
      "function New-Mark([int]$id, [double]$x, [double]$y, [double]$w, [double]$h, [string]$label) {",
      "  $mk = New-Object DeskMark; $mk.id = $id; $mk.x = $x; $mk.y = $y; $mk.w = $w; $mk.h = $h; $mk.label = $label; return $mk",
      "}",
      "function Invoke-Render([System.Drawing.Bitmap]$full, [string]$file, [string]$overlay, [DeskMark[]]$marks, [string]$grid, [int]$w, [int]$h, [int]$x, [int]$y) {",
      "  $a = [object[]]@($full, $file, [int]1280, [double]1.0, $x, $y, $w, $h, [int]-1, [int]-1, [int]0, [int]0, $overlay, $marks, $grid)",
      "  return $render.Invoke($null, $a)",
      "}",
      "function Count-Diff([string]$a, [string]$b) {",
      "  $ia = [System.Drawing.Image]::FromFile($a); $ib = [System.Drawing.Image]::FromFile($b)",
      "  try {",
      "    $ba = New-Object System.Drawing.Bitmap $ia; $bb = New-Object System.Drawing.Bitmap $ib",
      "    $n = 0",
      "    for ($yy = 0; $yy -lt $ba.Height; $yy += 2) { for ($xx = 0; $xx -lt $ba.Width; $xx += 2) { if ($ba.GetPixel($xx,$yy).ToArgb() -ne $bb.GetPixel($xx,$yy).ToArgb()) { $n++ } } }",
      "    $ba.Dispose(); $bb.Dispose()",
      "    return $n",
      "  } finally { $ia.Dispose(); $ib.Dispose() }",
      "}",
      "$dir = $env:EVOCU_OVERLAY_DIR",
      "$full = New-Full 240 160",
      "$plain = Join-Path $dir 'plain.png'; $none = Join-Path $dir 'none.png'; $som = Join-Path $dir 'som.png'",
      "$grid = Join-Path $dir 'grid.png'; $g8 = Join-Path $dir 'grid8.png'; $g6 = Join-Path $dir 'grid6.png'; $zoom = Join-Path $dir 'zoom.png'",
      "$s0 = Invoke-Render $full $plain '' ([DeskMark[]]@()) '' 0 0 0 0",
      "$sn = Invoke-Render $full $none 'none' ([DeskMark[]]@()) '' 0 0 0 0",
      "$marks = [DeskMark[]]@((New-Mark 7 20 30 50 24 ''), (New-Mark 8 200 120 60 50 'Send'), (New-Mark 9 5 5 10 8 ''))",
      "$s1 = Invoke-Render $full $som 'som' $marks '' 0 0 0 0",
      "$s2 = Invoke-Render $full $grid 'grid' ([DeskMark[]]@()) '' 0 0 0 0",
      "$s3 = Invoke-Render $full $g8 'grid' ([DeskMark[]]@()) '8x6' 0 0 0 0",
      "$s4 = Invoke-Render $full $g6 'grid' ([DeskMark[]]@()) '6x6' 0 0 0 0",
      "$s5 = Invoke-Render $full $zoom 'grid' ([DeskMark[]]@()) '6x6' 100 80 20 20",
"$zoomPlain = Join-Path $dir 'zoomplain.png'",
"$s6 = Invoke-Render $full $zoomPlain '' ([DeskMark[]]@()) '' 100 80 20 20",
      "if ($s0.width -ne 240 -or $s0.height -ne 160) { throw ('plain size ' + $s0.width + 'x' + $s0.height) }",
      "if ($s1.width -ne 240 -or $s1.height -ne 160) { throw ('som size ' + $s1.width + 'x' + $s1.height) }",
      "if ($s2.width -ne 240 -or $s2.height -ne 160) { throw ('grid size ' + $s2.width + 'x' + $s2.height) }",
      "if ($s3.width -ne 240 -or $s3.height -ne 160) { throw ('8x6 size ' + $s3.width + 'x' + $s3.height) }",
      "if ($s4.width -ne 240 -or $s4.height -ne 160) { throw ('6x6 size ' + $s4.width + 'x' + $s4.height) }",
      "if ($s5.width -ne 100 -or $s5.height -ne 80) { throw ('zoom size ' + $s5.width + 'x' + $s5.height) }",
      "if ($s1.clientWidth -ne 240 -or $s1.clientHeight -ne 160) { throw 'client size must stay the full bitmap' }",
      "$dNone = Count-Diff $plain $none",
      "$dSom = Count-Diff $plain $som",
      "$dGrid = Count-Diff $plain $grid",
      "$d8 = Count-Diff $plain $g8",
      "$d6 = Count-Diff $plain $g6",
      "$dDiff = Count-Diff $grid $g6",
      "$dZoom = Count-Diff $zoomPlain $zoom",
      "if ($dNone -ne 0) { throw ('none overlay changed pixels: ' + $dNone) }",
      "if ($dSom -le 0) { throw 'som overlay drew nothing' }",
      "if ($dGrid -le 0) { throw '12x8 grid drew nothing' }",
      "if ($d8 -le 0) { throw '8x6 grid drew nothing' }",
      "if ($d6 -le 0) { throw '6x6 grid drew nothing' }",
      "if ($dDiff -le 0) { throw '6x6 grid must differ from 12x8' }",
      "if ($dZoom -le 0) { throw 'zoomed 6x6 grid drew nothing' }",
      "$empty = Invoke-Render $full (Join-Path $dir 'som0.png') 'som' ([DeskMark[]]@()) '' 0 0 0 0",
      "if ((Count-Diff $plain (Join-Path $dir 'som0.png')) -ne 0) { throw 'som with no marks changed pixels' }",
      "try { Invoke-Render $full (Join-Path $dir 'bad1.png') 'bogus' ([DeskMark[]]@()) '' 0 0 0 0 | Out-Null; throw 'unknown overlay did not throw' } catch { if ($_.Exception.InnerException.Message -notmatch 'unknown overlay') { throw } }",
      "try { Invoke-Render $full (Join-Path $dir 'bad2.png') 'grid' ([DeskMark[]]@()) '9x9' 0 0 0 0 | Out-Null; throw 'unknown grid did not throw' } catch { if ($_.Exception.InnerException.Message -notmatch 'grid must be 12x8, 8x6 or 6x6') { throw } }",
      "Write-Output ('OVERLAY_OK none=' + $dNone + ' som=' + $dSom + ' grid=' + $dGrid + ' g8=' + $d8 + ' g6=' + $d6 + ' g12v6=' + $dDiff + ' zoom=' + $dZoom)",
    ].join('\n');
    const run = spawnSync('powershell.exe', [...PS, '-Command', script], {
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, EVOCU_HELPER: HELPER, EVOCU_OVERLAY_DIR: dir },
    });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(run.stdout, /OVERLAY_OK none=0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
