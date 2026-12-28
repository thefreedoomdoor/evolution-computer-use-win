// tests/nativeLoader.test.ts
// W3-A tests for the precompiled native DLL fast path and its deterministic builder.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const NATIVE_MANIFEST_PATH = join(ROOT, 'scripts', 'native', 'manifest.json');
export const WIN32_DLL_PATH = join(ROOT, 'scripts', 'native', 'wcu-win32-netfx.dll');
export const SESSION_DLL_PATH = join(ROOT, 'scripts', 'native', 'wcu-session-netfx.dll');
export const TAKEOVER_DLL_PATH = join(ROOT, 'scripts', 'native', 'wcu-takeover-netfx.dll');
export const NATIVE_LOADER_PATH = join(ROOT, 'scripts', 'native-loader.ps1');
export const BUILD_NATIVE_PATH = join(ROOT, 'scripts', 'build-native.ps1');
const WIN32_PS_PATH = join(ROOT, 'src', 'desktop', 'win32.ps1');
const HOST_PS_PATH = join(ROOT, 'scripts', 'child-session-host.ps1');
const LAUNCH_PS_PATH = join(ROOT, 'scripts', 'child-session-launch.ps1');
const TAKEOVER_CS_PATH = join(ROOT, 'scripts', 'windows-takeover.cs');

const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
const WINDOWS_ONLY: string | false = process.platform === 'win32' ? false : 'Windows only';

export interface NativeManifestEntry { file: string; sourceHash: string; sha256: string; }
export interface NativeManifest { schemaVersion: number; version?: string; runtime: string; helpers: Record<string, NativeManifestEntry>; }

export function nativeSourceHash(source: string): string {
  const normalized = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return createHash('sha256').update(Buffer.from(normalized, 'utf8')).digest('hex').slice(0, 16).toLowerCase();
}

export function extractCSharpBlock(text: string, marker: string): string {
  const blocks: string[] = [];
  for (const match of text.matchAll(/@'\r?\n([\s\S]*?)\r?\n'@/g)) blocks.push(match[1]);
  const hits = blocks.filter((block) => block.includes(marker));
  if (hits.length !== 1) throw new Error('Expected exactly one C# block containing ' + marker + ', found ' + hits.length);
  return hits[0];
}

export const WIN32_SOURCE_BLOCK = extractCSharpBlock(readFileSync(WIN32_PS_PATH, 'utf8'), 'public static class Desk');
export const HOST_SOURCE_BLOCK = extractCSharpBlock(readFileSync(HOST_PS_PATH, 'utf8'), 'public static class ChildSessionNative');
export const LAUNCH_SOURCE_BLOCK = extractCSharpBlock(readFileSync(LAUNCH_PS_PATH, 'utf8'), 'public static class SessionLaunchNative');
export const SESSION_SOURCE_BLOCK = HOST_SOURCE_BLOCK + '\n' + LAUNCH_SOURCE_BLOCK;
export const WIN32_SOURCE_HASH = nativeSourceHash(WIN32_SOURCE_BLOCK);
export const SESSION_SOURCE_HASH = nativeSourceHash(SESSION_SOURCE_BLOCK);
export const TAKEOVER_SOURCE_HASH = nativeSourceHash(readFileSync(TAKEOVER_CS_PATH, 'utf8'));

function readManifest(): NativeManifest {
  return JSON.parse(readFileSync(NATIVE_MANIFEST_PATH, 'utf8')) as NativeManifest;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256File(path: string): string {
  return sha256Hex(readFileSync(path));
}

function psQuote(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

interface PowerRun { status: number | null; stdout: string; stderr: string; }

function runPowerShellFile(scriptPath: string, extraEnv?: Record<string, string>, timeoutMs = 300000): PowerRun {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.WCU_DISABLE_PRECOMPILED;
  if (extraEnv !== undefined) Object.assign(env, extraEnv);
  // .NET Framework exception text follows CurrentUICulture; pin it so the exact assertions do not vary with the OS display language.
  const command = "[Threading.Thread]::CurrentThread.CurrentUICulture = [Globalization.CultureInfo]::GetCultureInfo('en-US'); & " + psQuote(scriptPath);
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-Command', command], { timeout: timeoutMs, encoding: 'utf8', env });
  if (result.error) throw result.error;
  return { status: result.status, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
}

function withTemp<T>(label: string, body: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-native-' + label + '-'));
  try { return body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function parseFields(stdout: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) fields[line.slice(0, at)] = line.slice(at + 1);
  }
  return fields;
}

interface LoaderRootOptions { name?: string; source?: string; dll?: Buffer; }

function writeLoaderRoot(dir: string, options: LoaderRootOptions = {}): string {
  const name = options.name ?? 'takeover';
  const source = options.source ?? WIN32_SOURCE_BLOCK;
  const dll = options.dll ?? readFileSync(WIN32_DLL_PATH);
  const root = join(dir, 'loader-root');
  const nativeDir = join(root, 'native');
  mkdirSync(nativeDir, { recursive: true });
  writeFileSync(join(nativeDir, 'wcu-' + name + '-netfx.dll'), dll);
  const entry: NativeManifestEntry = { file: 'wcu-' + name + '-netfx.dll', sourceHash: nativeSourceHash(source), sha256: sha256Hex(dll) };
  const manifest: NativeManifest = { schemaVersion: 1, version: '0.6.3', runtime: 'netfx-clr4', helpers: { [name]: entry } };
  writeFileSync(join(nativeDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return root;
}

function writeLoaderHarness(dir: string, root: string, sourcePath: string, name = 'takeover', loaderPath = NATIVE_LOADER_PATH): string {
  const scriptPath = join(dir, 'loader-harness.ps1');
  const text = [
    "$ErrorActionPreference = 'Stop'",
    '. ' + psQuote(loaderPath),
    'function Find-DeskType {',
    '  foreach ($assembly in [AppDomain]::CurrentDomain.GetAssemblies()) {',
    '    try { if ($null -ne $assembly.GetType(\'Desk\', $false)) { return $true } } catch { }',
    '  }',
    '  return $false',
    '}',
    'try {',
    '  $source = [IO.File]::ReadAllText(' + psQuote(sourcePath) + ', [Text.Encoding]::UTF8)',
    '  $result = Import-PackagedHelper -Name ' + psQuote(name) + ' -Source $source -Root ' + psQuote(root),
    "  Write-Output ('RESULT=' + $result)",
    "  Write-Output ('TYPE_LOADED_BEFORE=' + (Find-DeskType))",
    '  if (-not $result) {',
    '    $fx = [Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()',
    '    $refs = @((Join-Path $fx \'System.Drawing.dll\'), (Join-Path $fx \'WPF\\UIAutomationClient.dll\'), (Join-Path $fx \'WPF\\UIAutomationTypes.dll\'), (Join-Path $fx \'WPF\\WindowsBase.dll\'), (Join-Path $fx \'Accessibility.dll\'))',
    '    Add-Type -TypeDefinition $source -ReferencedAssemblies $refs',
    "    Write-Output ('SOURCE_TYPE=' + (Find-DeskType))",
    '  }',
    '} catch {',
    "  [Console]::Error.WriteLine('HARNESS_ERROR=' + $_.Exception.ToString())",
    '  exit 90',
    '}',
  ].join('\n');
  writeFileSync(scriptPath, text, 'utf8');
  return scriptPath;
}

test('native manifest has both new helper entries with well-formed hashes', { skip: WINDOWS_ONLY }, () => {
  const manifest = readManifest();
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.runtime, 'netfx-clr4');
  for (const [name, file] of [['win32', 'wcu-win32-netfx.dll'], ['session', 'wcu-session-netfx.dll'], ['takeover', 'wcu-takeover-netfx.dll']] as Array<[string, string]>) {
    const entry = manifest.helpers[name];
    assert.ok(entry, name + ' entry missing');
    assert.equal(entry.file, file);
    assert.match(entry.sourceHash, /^[0-9a-f]{16}$/);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  }
});

test('manifest sourceHash equals the live source block hash for both helpers', { skip: WINDOWS_ONLY }, () => {
  const manifest = readManifest();
  assert.equal(manifest.helpers.win32.sourceHash, WIN32_SOURCE_HASH);
  assert.equal(manifest.helpers.session.sourceHash, SESSION_SOURCE_HASH);
  assert.equal(manifest.helpers.takeover.sourceHash, TAKEOVER_SOURCE_HASH);
  assert.equal(WIN32_SOURCE_HASH, '7b4c150c4e3afbf9');
  assert.equal(SESSION_SOURCE_HASH, 'ef69dd8dae5045be');
  assert.equal(TAKEOVER_SOURCE_HASH, 'e751dc06b15f9dd6');
});

test('manifest sha256 equals the bytes of both built DLLs', { skip: WINDOWS_ONLY }, () => {
  const manifest = readManifest();
  for (const [name, path] of [['win32', WIN32_DLL_PATH], ['session', SESSION_DLL_PATH], ['takeover', TAKEOVER_DLL_PATH]] as Array<[string, string]>) {
    assert.ok(existsSync(path), path + ' missing');
    assert.ok(readFileSync(path).length > 0);
    assert.equal(sha256File(path), manifest.helpers[name].sha256);
  }
});

test('win32 DLL loads in Windows PowerShell and exposes the Desk types and methods', { skip: WINDOWS_ONLY }, () => {
  withTemp('reflection', (dir) => {
    const script = join(dir, 'reflection.ps1');
    writeFileSync(script, [
      "$ErrorActionPreference = 'Stop'",
      "$a = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes(" + psQuote(WIN32_DLL_PATH) + "))",
      "$b = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes(" + psQuote(SESSION_DLL_PATH) + "))",
      "$out = [pscustomobject]@{ winAssembly = $a.GetName().Name; sessionAssembly = $b.GetName().Name; winTypes = @($a.GetTypes() | Where-Object { $_.IsPublic } | ForEach-Object { $_.FullName } | Sort-Object); sessionTypes = @($b.GetTypes() | Where-Object { $_.IsPublic } | ForEach-Object { $_.FullName } | Sort-Object); deskMethods = @($a.GetType('Desk').GetMethods([Reflection.BindingFlags]'Public,Static,DeclaredOnly') | ForEach-Object { $_.Name } | Sort-Object -Unique) }",
      "$out | ConvertTo-Json -Compress -Depth 4",
    ].join('\n'), 'utf8');
    const run = runPowerShellFile(script);
    assert.equal(run.status, 0, run.stderr);
    const info = JSON.parse(run.stdout) as { winAssembly: string; sessionAssembly: string; winTypes: string[]; sessionTypes: string[]; deskMethods: string[] };
    assert.equal(info.winAssembly, 'wcu-win32-netfx');
    assert.equal(info.sessionAssembly, 'wcu-session-netfx');
    assert.ok(info.winTypes.includes('Desk'));
    assert.ok(info.winTypes.includes('DeskWindow'));
    assert.ok(info.winTypes.includes('DeskShot'));
    for (const method of ['Uia', 'Shot', 'Click', 'Type', 'Windows', 'RealKey']) assert.ok(info.deskMethods.includes(method), 'missing Desk method ' + method);
    assert.ok(info.deskMethods.length >= 30, 'unexpectedly few Desk methods: ' + info.deskMethods.length);
    assert.ok(info.sessionTypes.includes('ChildSessionNative'));
    assert.ok(info.sessionTypes.includes('ChildSessionCredentialNative'));
    assert.ok(info.sessionTypes.includes('EvolutionCuChildSession.SessionLaunchNative'));
    assert.ok(info.sessionTypes.includes('ChildSessionAxHost'));
  });
});

test('cold start: precompiled load recorded against Add-Type source compile (no absolute threshold)', { skip: WINDOWS_ONLY }, (t) => {
  withTemp('timing', (dir) => {
    const sourcePath = join(dir, 'win32-block.cs');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const script = join(dir, 'timing.ps1');
    writeFileSync(script, [
      '$Mode = $env:MODE',
      "$ErrorActionPreference = 'Stop'",
      "if ($Mode -eq 'precompiled') {",
      '  $sw = [Diagnostics.Stopwatch]::StartNew()',
      "  $a = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes(" + psQuote(WIN32_DLL_PATH) + "))",
      '  if ($null -eq $a.GetType(\'Desk\')) { throw \'Desk type missing\' }',
      '  $sw.Stop()',
      "} else {",
      "  $source = [IO.File]::ReadAllText(" + psQuote(sourcePath) + ", [Text.Encoding]::UTF8)",
      '  $sw = [Diagnostics.Stopwatch]::StartNew()',
      "  $fx = [Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()",
      "  $refs = @((Join-Path $fx 'System.Drawing.dll'), (Join-Path $fx 'WPF\\UIAutomationClient.dll'), (Join-Path $fx 'WPF\\UIAutomationTypes.dll'), (Join-Path $fx 'WPF\\WindowsBase.dll'), (Join-Path $fx 'Accessibility.dll'))",
      "  Add-Type -TypeDefinition $source -ReferencedAssemblies $refs",
      '  if ($null -eq (\'Desk\' -as [type])) { throw \'Desk type missing\' }',
      '  $sw.Stop()',
      '}',
      "Write-Output ('ELAPSED_MS=' + [Math]::Round($sw.Elapsed.TotalMilliseconds, 2))",
      "Write-Output 'TYPE_OK=1'",
    ].join('\n'), 'utf8');
    const pre = runPowerShellFile(script, { MODE: 'precompiled' });
    const src = runPowerShellFile(script, { MODE: 'source' });
    assert.equal(pre.status, 0, pre.stderr);
    assert.equal(src.status, 0, src.stderr);
    assert.equal(parseFields(pre.stdout).TYPE_OK, '1');
    assert.equal(parseFields(src.stdout).TYPE_OK, '1');
    const preMs = Number(parseFields(pre.stdout).ELAPSED_MS);
    const srcMs = Number(parseFields(src.stdout).ELAPSED_MS);
    assert.ok(Number.isFinite(preMs) && preMs > 0);
    assert.ok(Number.isFinite(srcMs) && srcMs > 0);
    t.diagnostic('cold-start comparison recorded only (no threshold): precompiled Load=' + preMs + 'ms, Add-Type source compile=' + srcMs + 'ms, ratio=' + (srcMs / preMs).toFixed(2) + 'x');
  });
});

test('precompiled path returns true for an intact manifest/DLL pair with the production whitelist', { skip: WINDOWS_ONLY }, () => {
  withTemp('positive', (dir) => {
    const root = writeLoaderRoot(dir, { name: 'win32' });
    const sourcePath = join(dir, 'source.txt');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const loader = readFileSync(NATIVE_LOADER_PATH, 'utf8');
    assert.ok(loader.includes("'^(native|ocr|clipboard|takeover|win32|session)$'"), 'production whitelist must admit win32 and session');
    const harness = writeLoaderHarness(dir, root, sourcePath, 'win32', NATIVE_LOADER_PATH);
    const run = runPowerShellFile(harness);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    assert.equal(parseFields(run.stdout).RESULT, 'True');
  });
});

test('the production whitelist still rejects a helper name outside it', { skip: WINDOWS_ONLY }, () => {
  withTemp('whitelist-reject', (dir) => {
    const root = writeLoaderRoot(dir, { name: 'evil' });
    const sourcePath = join(dir, 'source.txt');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const harness = writeLoaderHarness(dir, root, sourcePath, 'evil', NATIVE_LOADER_PATH);
    const run = runPowerShellFile(harness);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(parseFields(run.stdout).RESULT, 'False');
    assert.match(run.stderr, /Precompiled evil unavailable: Invalid helper filename\. Falling back to source\./);
  });
});

test('source hash mismatch rejects the stale DLL and falls back to source compilation', { skip: WINDOWS_ONLY }, () => {
  withTemp('mismatch', (dir) => {
    const source = WIN32_SOURCE_BLOCK + '\n// drift: this source no longer matches the manifest\n';
    const root = writeLoaderRoot(dir, { source: WIN32_SOURCE_BLOCK });
    const sourcePath = join(dir, 'drifted.txt');
    writeFileSync(sourcePath, source, 'utf8');
    const harness = writeLoaderHarness(dir, root, sourcePath);
    const run = runPowerShellFile(harness);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(parseFields(run.stdout).RESULT, 'False');
    assert.equal(parseFields(run.stdout).TYPE_LOADED_BEFORE, 'False');
    assert.equal(parseFields(run.stdout).SOURCE_TYPE, 'True');
    assert.equal(run.stderr.trim(), 'Precompiled takeover unavailable: Helper source changed; rebuild native artifacts. Falling back to source.');
  });
});

test('WCU_DISABLE_PRECOMPILED=1 skips the DLL and falls back to source compilation', { skip: WINDOWS_ONLY }, () => {
  withTemp('disabled', (dir) => {
    const root = writeLoaderRoot(dir);
    const sourcePath = join(dir, 'source.txt');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const harness = writeLoaderHarness(dir, root, sourcePath);
    const run = runPowerShellFile(harness, { WCU_DISABLE_PRECOMPILED: '1' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(parseFields(run.stdout).RESULT, 'False');
    assert.equal(parseFields(run.stdout).TYPE_LOADED_BEFORE, 'False');
    assert.equal(parseFields(run.stdout).SOURCE_TYPE, 'True');
    assert.equal(run.stderr, '');
  });
});

test('missing DLL is rejected with the exact message and no type is loaded', { skip: WINDOWS_ONLY }, () => {
  withTemp('missing-dll', (dir) => {
    const root = writeLoaderRoot(dir);
    const sourcePath = join(dir, 'source.txt');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const dllPath = join(root, 'native', 'wcu-takeover-netfx.dll');
    rmSync(dllPath);
    const harness = writeLoaderHarness(dir, root, sourcePath);
    const run = runPowerShellFile(harness);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(parseFields(run.stdout).RESULT, 'False');
    assert.equal(parseFields(run.stdout).TYPE_LOADED_BEFORE, 'False');
    // PowerShell resolves the long path; TEMP may be an 8.3 short path (FREEZI~1), so canonicalize the root.
    const canonicalDir = realpathSync.native(dir);
    const canonicalDllPath = join(canonicalDir, 'loader-root', 'native', 'wcu-takeover-netfx.dll');
    const expected = 'Precompiled takeover unavailable: Exception calling "GetAttributes" with "1" argument(s): "Could not find file \'' + canonicalDllPath + '\'." Falling back to source.';
    assert.equal(run.stderr.trim(), expected);
  });
});

test('corrupted DLL bytes are rejected by the SHA-256 integrity check', { skip: WINDOWS_ONLY }, () => {
  withTemp('corrupt-dll', (dir) => {
    const root = writeLoaderRoot(dir);
    const dllPath = join(root, 'native', 'wcu-takeover-netfx.dll');
    const dll = Buffer.from(readFileSync(dllPath));
    dll[dll.length - 1] = dll[dll.length - 1] ^ 0xff;
    writeFileSync(dllPath, dll);
    const sourcePath = join(dir, 'source.txt');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const harness = writeLoaderHarness(dir, root, sourcePath);
    const run = runPowerShellFile(harness);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(parseFields(run.stdout).RESULT, 'False');
    assert.equal(parseFields(run.stdout).TYPE_LOADED_BEFORE, 'False');
    assert.equal(run.stderr.trim(), 'Precompiled takeover unavailable: Helper binary integrity check failed. Falling back to source.');
  });
});

test('a tampered sha256 in the manifest is rejected by the integrity check', { skip: WINDOWS_ONLY }, () => {
  withTemp('tampered-sha', (dir) => {
    const root = writeLoaderRoot(dir);
    const manifestPath = join(root, 'native', 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as NativeManifest;
    manifest.helpers.takeover.sha256 = '0'.repeat(64);
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    const sourcePath = join(dir, 'source.txt');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const harness = writeLoaderHarness(dir, root, sourcePath);
    const run = runPowerShellFile(harness);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(parseFields(run.stdout).RESULT, 'False');
    assert.equal(parseFields(run.stdout).TYPE_LOADED_BEFORE, 'False');
    assert.equal(run.stderr.trim(), 'Precompiled takeover unavailable: Helper binary integrity check failed. Falling back to source.');
  });
});

test('unsupported manifest schema is rejected exactly instead of loading', { skip: WINDOWS_ONLY }, () => {
  withTemp('schema', (dir) => {
    const root = writeLoaderRoot(dir);
    const manifestPath = join(root, 'native', 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as NativeManifest;
    manifest.schemaVersion = 2;
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    const sourcePath = join(dir, 'source.txt');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const harness = writeLoaderHarness(dir, root, sourcePath);
    const run = runPowerShellFile(harness);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(parseFields(run.stdout).RESULT, 'False');
    assert.equal(run.stderr.trim(), 'Precompiled takeover unavailable: Unsupported native manifest or runtime. Falling back to source.');
  });
});

test('malformed manifest JSON fails closed (no silent success)', { skip: WINDOWS_ONLY }, () => {
  withTemp('bad-json', (dir) => {
    const root = writeLoaderRoot(dir);
    writeFileSync(join(root, 'native', 'manifest.json'), 'not json', 'utf8');
    const sourcePath = join(dir, 'source.txt');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const harness = writeLoaderHarness(dir, root, sourcePath);
    const run = runPowerShellFile(harness);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(parseFields(run.stdout).RESULT, 'False');
    assert.equal(parseFields(run.stdout).TYPE_LOADED_BEFORE, 'False');
    assert.equal(run.stderr.trim(), 'Precompiled takeover unavailable: Invalid JSON primitive: not. Falling back to source.');
  });
});

test('absent manifest fails closed without an exception message', { skip: WINDOWS_ONLY }, () => {
  withTemp('no-manifest', (dir) => {
    const root = writeLoaderRoot(dir);
    rmSync(join(root, 'native', 'manifest.json'));
    const sourcePath = join(dir, 'source.txt');
    writeFileSync(sourcePath, WIN32_SOURCE_BLOCK, 'utf8');
    const harness = writeLoaderHarness(dir, root, sourcePath);
    const run = runPowerShellFile(harness);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(parseFields(run.stdout).RESULT, 'False');
    assert.equal(parseFields(run.stdout).TYPE_LOADED_BEFORE, 'False');
    assert.equal(run.stderr, '');
  });
});

test('build-native.ps1 is pure ASCII and parses with zero PowerShell AST errors', { skip: WINDOWS_ONLY }, () => {
  const source = readFileSync(BUILD_NATIVE_PATH, 'utf8');
  let nonAscii = 0;
  for (let i = 0; i < source.length; i += 1) if (source.charCodeAt(i) > 127) nonAscii += 1;
  assert.equal(nonAscii, 0);
  assert.notEqual(source.charCodeAt(0), 0xfeff);
  const pathArg = BUILD_NATIVE_PATH.replace(/'/g, "''");
  const command = [
    "$ErrorActionPreference = 'Stop'",
    '$tokens = $null; $errors = $null',
    "[System.Management.Automation.Language.Parser]::ParseFile('" + pathArg + "', [ref]$tokens, [ref]$errors) | Out-Null",
    "Write-Output ('TOKENS=' + $tokens.Count)",
    "Write-Output ('ERRORS=' + $errors.Count)",
    "foreach ($e in $errors) { Write-Output ('ERROR=' + $e.Message) }",
  ].join('; ');
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-Command', command], { timeout: 180000, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const errors = /^ERRORS=(\d+)$/m.exec(String(result.stdout));
  const tokens = /^TOKENS=(\d+)$/m.exec(String(result.stdout));
  assert.ok(errors, String(result.stdout));
  assert.ok(tokens, String(result.stdout));
  assert.equal(Number(errors[1]), 0, String(result.stdout));
  assert.ok(Number(tokens[1]) > 0);
});

test('build-native.ps1 is repeatable in a temp root and leaves production bytes unchanged', { skip: WINDOWS_ONLY }, () => {
  const baseline = readManifest();
  const baselineWin = sha256File(WIN32_DLL_PATH);
  const baselineSession = sha256File(SESSION_DLL_PATH);
  const baselineTakeover = sha256File(TAKEOVER_DLL_PATH);
  withTemp('rebuild', (dir) => {
    mkdirSync(join(dir, 'src', 'desktop'), { recursive: true });
    mkdirSync(join(dir, 'scripts', 'native'), { recursive: true });
    cpSync(WIN32_PS_PATH, join(dir, 'src', 'desktop', 'win32.ps1'));
    cpSync(HOST_PS_PATH, join(dir, 'scripts', 'child-session-host.ps1'));
    cpSync(LAUNCH_PS_PATH, join(dir, 'scripts', 'child-session-launch.ps1'));
    cpSync(TAKEOVER_CS_PATH, join(dir, 'scripts', 'windows-takeover.cs'));
    cpSync(NATIVE_LOADER_PATH, join(dir, 'scripts', 'native-loader.ps1'));
    cpSync(BUILD_NATIVE_PATH, join(dir, 'scripts', 'build-native.ps1'));
    cpSync(NATIVE_MANIFEST_PATH, join(dir, 'scripts', 'native', 'manifest.json'));
    const script = join(dir, 'scripts', 'build-native.ps1');
    const run1 = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-File', script, '-Root', dir], { timeout: 300000, encoding: 'utf8' });
    if (run1.error) throw run1.error;
    assert.equal(run1.status, 0, run1.stderr + run1.stdout);
    const firstWin = sha256File(join(dir, 'scripts', 'native', 'wcu-win32-netfx.dll'));
    const firstSession = sha256File(join(dir, 'scripts', 'native', 'wcu-session-netfx.dll'));
    const firstTakeover = sha256File(join(dir, 'scripts', 'native', 'wcu-takeover-netfx.dll'));
    const run2 = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-File', script, '-Root', dir], { timeout: 300000, encoding: 'utf8' });
    if (run2.error) throw run2.error;
    assert.equal(run2.status, 0, run2.stderr + run2.stdout);
    assert.equal(firstWin, baselineWin);
    assert.equal(firstSession, baselineSession);
    assert.equal(firstTakeover, baselineTakeover);
    assert.equal(sha256File(join(dir, 'scripts', 'native', 'wcu-win32-netfx.dll')), firstWin);
    assert.equal(sha256File(join(dir, 'scripts', 'native', 'wcu-session-netfx.dll')), firstSession);
    assert.equal(sha256File(join(dir, 'scripts', 'native', 'wcu-takeover-netfx.dll')), firstTakeover);
    const rebuilt = JSON.parse(readFileSync(join(dir, 'scripts', 'native', 'manifest.json'), 'utf8')) as NativeManifest;
    assert.equal(rebuilt.helpers.win32.sha256, baseline.helpers.win32.sha256);
    assert.equal(rebuilt.helpers.session.sha256, baseline.helpers.session.sha256);
    assert.equal(rebuilt.helpers.takeover.sha256, baseline.helpers.takeover.sha256);
  });
});

test('child-session-host.ps1 and child-session-launch.ps1 load precompiled wcu-session-netfx.dll fast path and honor WCU_DISABLE_PRECOMPILED', { skip: WINDOWS_ONLY }, () => {
  const hostBody = readFileSync(HOST_PS_PATH, 'utf8');
  const launchBody = readFileSync(LAUNCH_PS_PATH, 'utf8');
  assert.match(hostBody, /Import-PackagedHelper -Name session/);
  assert.match(launchBody, /Import-PackagedHelper -Name session/);

  const probeScript = [
    '$hostText = [IO.File]::ReadAllText(' + psQuote(HOST_PS_PATH) + ', [Text.Encoding]::UTF8)',
    '$hStart = $hostText.IndexOf("Add-Type -AssemblyName System.Windows.Forms")',
    '$cut = $hostText.IndexOf("# ----- host state -----")',
    'if ($hStart -lt 0 -or $cut -lt 0) { throw "missing host markers" }',
    '$hostSlice = $hostText.Substring($hStart, $cut - $hStart).Replace("`$PSScriptRoot", ' + psQuote(psQuote(join(ROOT, 'scripts'))) + ')',
    'Invoke-Expression $hostSlice',
    '$asmHost = [ChildSessionNative].Assembly.Location',
    '$hostPrecompiled = $precompiledSession',
    '$launchText = [IO.File]::ReadAllText(' + psQuote(LAUNCH_PS_PATH) + ', [Text.Encoding]::UTF8)',
    '$lCut = $launchText.IndexOf("# --- small helpers ---")',
    'if ($lCut -lt 0) { throw "missing launch helper marker" }',
    '$paramEnd = $launchText.IndexOf(\'$ErrorActionPreference = \'\'Stop\'\'\')',
    'if ($paramEnd -lt 0) { throw "missing launch setup marker" }',
    '$ScriptsRoot = ""',
    '$StagedJob = ""',
    '$launchSlice = $launchText.Substring($paramEnd, $lCut - $paramEnd).Replace("`$PSScriptRoot", ' + psQuote(psQuote(join(ROOT, 'scripts'))) + ')',
    'Invoke-Expression $launchSlice',
    '$launchPrecompiled = $precompiledSession',
    '$launchAsm = [EvolutionCuChildSession.SessionLaunchNative].Assembly.FullName',
    '[Console]::Out.WriteLine((@{ hostPrecompiled = $hostPrecompiled; launchPrecompiled = $launchPrecompiled; sameAsm = ([ChildSessionNative].Assembly.FullName -eq $launchAsm); hasCred = ($null -ne [ChildSessionCredentialNative]); hasAx = ($null -ne [ChildSessionAxHost]); hostLoc = $asmHost } | ConvertTo-Json -Compress))',
  ].join('\n');

  const fastRun = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-Command', probeScript], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, WCU_DISABLE_PRECOMPILED: '' },
  });
  assert.equal(fastRun.status, 0, fastRun.stderr + fastRun.stdout);
  const fast = JSON.parse(fastRun.stdout.trim()) as { hostPrecompiled: boolean; launchPrecompiled: boolean; sameAsm: boolean; hasCred: boolean; hasAx: boolean; hostLoc: string };
  assert.equal(fast.hostPrecompiled, true);
  assert.equal(fast.launchPrecompiled, true);
  assert.equal(fast.sameAsm, true);
  assert.equal(fast.hasCred, true);
  assert.equal(fast.hasAx, true);
  assert.equal(fast.hostLoc, '');

  const fallbackRun = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-Command', probeScript], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, WCU_DISABLE_PRECOMPILED: '1' },
  });
  assert.equal(fallbackRun.status, 0, fallbackRun.stderr + fallbackRun.stdout);
  const slow = JSON.parse(fallbackRun.stdout.trim()) as { hostPrecompiled: boolean; launchPrecompiled: boolean; sameAsm: boolean; hasCred: boolean; hasAx: boolean };
  assert.equal(slow.hostPrecompiled, false);
  assert.equal(slow.launchPrecompiled, false);
  assert.equal(slow.sameAsm, false);
  assert.equal(slow.hasCred, true);
  assert.equal(slow.hasAx, true);
});

test('staged copy of child-session-launch.ps1 resolves scriptsRoot from its own location and ignores the job scriptsRoot', { skip: WINDOWS_ONLY }, t => {
  const stageDir = mkdtempSync(join(tmpdir(), 'wcu-launch-staged-'));
  t.after(() => rmSync(stageDir, { recursive: true, force: true }));
  const stagedLaunch = join(stageDir, 'child-session-launch.ps1');
  const jobFile = join(stageDir, 'child-session-job.json');
  cpSync(LAUNCH_PS_PATH, stagedLaunch);
  cpSync(NATIVE_LOADER_PATH, join(stageDir, 'native-loader.ps1'));
  cpSync(HOST_PS_PATH, join(stageDir, 'child-session-host.ps1'));
  cpSync(join(ROOT, 'scripts', 'native'), join(stageDir, 'native'), { recursive: true });
  writeFileSync(jobFile, JSON.stringify({ scriptsRoot: join(ROOT, 'scripts') }), 'utf8');

  const stagedProbe = [
    '$launchText = [IO.File]::ReadAllText(' + psQuote(stagedLaunch) + ', [Text.Encoding]::UTF8)',
    '$lCut = $launchText.IndexOf("# --- small helpers ---")',
    '$paramEnd = $launchText.IndexOf(\'$ErrorActionPreference = \'\'Stop\'\'\')',
    '$ScriptsRoot = ""',
    '$StagedJob = ' + psQuote(jobFile),
    '$launchSlice = $launchText.Substring($paramEnd, $lCut - $paramEnd).Replace("`$PSScriptRoot", ' + psQuote(psQuote(stageDir)) + ')',
    'Invoke-Expression $launchSlice',
    '$stagedManifest = [IO.File]::ReadAllText((Join-Path $resolvedScriptsRoot "native/manifest.json"), [Text.Encoding]::UTF8) | ConvertFrom-Json',
    '$sourceMatches = ($stagedManifest.helpers.session.sourceHash -ceq (Get-NativeSourceHash $sessionSource))',
    '[Console]::Out.WriteLine((@{ stagedPrecompiled = $precompiledSession; sourceMatches = $sourceMatches; hasType = ($null -ne [EvolutionCuChildSession.SessionLaunchNative]); resolvedRoot = $resolvedScriptsRoot } | ConvertTo-Json -Compress))',
  ].join('\n');

  const run = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-Command', stagedProbe], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, WCU_DISABLE_PRECOMPILED: '' },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const res = JSON.parse(run.stdout.trim()) as { stagedPrecompiled: boolean; sourceMatches: boolean; hasType: boolean; resolvedRoot: string };
  assert.equal(res.resolvedRoot, stageDir);
  assert.equal(res.hasType, true);
  // The precompiled DLL is used only when the manifest matches the staged script's own source.
  assert.equal(res.stagedPrecompiled, res.sourceMatches);
});
