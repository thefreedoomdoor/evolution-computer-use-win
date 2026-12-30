// tests/buildInstaller.test.ts
// scripts/build-installer.ps1：-GenerateOnly 也校验必需产物（lib、Chromium 入口存在且 SHA-256 匹配）。
// 在临时目录复制脚本与最小布局运行，不写仓库 artifacts、不调用 ISCC。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/build-installer.ps1', import.meta.url));
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows only';
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
const ENTRY_REL = 'win64-1.2.3.4/chrome-headless-shell-win64/chrome-headless-shell.exe';
const EXE_CONTENT = 'fake-chromium-headless-shell';
const EXE_SHA = createHash('sha256').update(EXE_CONTENT).digest('hex');
const REFUSE = '拒绝打包：缺少必需产物：';

const roots: string[] = [];
test.after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

function put(root: string, rel: string, content: string): void {
  const file = join(root, ...rel.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

interface LayoutOptions {
  exe?: boolean;
  exeContent?: string;
  cli?: boolean;
  license?: boolean;
  chromiumLicense?: boolean;
  manifest?: boolean;
  manifestEntry?: string;
  manifestSha?: string;
}

function makeLayout(options: LayoutOptions = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'evocu-installer-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(SCRIPT_PATH, join(root, 'scripts', 'build-installer.ps1'));
  put(root, 'package.json', JSON.stringify({ name: 'evolution-computer-use-win', version: '9.9.9', author: 'tester', homepage: 'https://example.invalid' }, null, 2));
  put(root, 'lib/index.js', '// index');
  if (options.cli !== false) put(root, 'lib/cli.js', '// cli');
  if (options.license !== false) put(root, 'LICENSE', 'MIT');
  if (options.chromiumLicense !== false) put(root, 'vendor/chromium/LICENSE.headless_shell', 'BSD-3-Clause');
  if (options.manifest !== false) {
    const manifest: Record<string, unknown> = {
      schema: 1,
      name: 'chromium-headless-shell',
      version: '1.2.3.4',
      platform: 'win64',
      entry: options.manifestEntry ?? ENTRY_REL,
      entrySha256: options.manifestSha ?? EXE_SHA,
    };
    put(root, 'vendor/chromium/manifest.json', JSON.stringify(manifest, null, 2));
  }
  if (options.exe !== false) put(root, 'vendor/chromium/' + ENTRY_REL, options.exeContent ?? EXE_CONTENT);
  return root;
}

interface ScriptRun { status: number | null; stdout: string; stderr: string; }

function runInstaller(root: string, extraArgs: string[] = ['-GenerateOnly']): ScriptRun {
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-File', join(root, 'scripts', 'build-installer.ps1'), ...extraArgs, '-OutputDir', join(root, 'out')], {
    timeout: 60000,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('完整布局：-GenerateOnly 生成 .iss 并退出 0', { skip: WINDOWS_ONLY }, () => {
  const root = makeLayout();
  const run = runInstaller(root);
  assert.equal(run.status, 0, run.stderr);
  const iss = readFileSync(join(root, 'out', 'evolution-computer-use-win-9.9.9.iss'), 'utf8');
  assert.match(iss, /^#define MyAppVersion "9\.9\.9"$/m);
  assert.match(iss, /^OutputBaseFilename=evolution-computer-use-win-9\.9\.9-setup$/m);
  assert.match(run.stdout.trimEnd(), /^已生成 Inno Setup 脚本：.+evolution-computer-use-win-9\.9\.9\.iss\n只生成 \.iss（-GenerateOnly），不调用 ISCC。$/);
});

test('缺少 Chromium 可执行文件：-GenerateOnly 拒绝并退出 1', { skip: WINDOWS_ONLY }, () => {
  const root = makeLayout({ exe: false });
  const run = runInstaller(root);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr.trimEnd(), REFUSE + 'vendor\\chromium\\win64-1.2.3.4\\chrome-headless-shell-win64\\chrome-headless-shell.exe（Chromium 可执行文件不存在，先 node scripts/fetch-chromium.mjs）');
});

test('入口 SHA-256 与 manifest 不符：拒绝并退出 1', { skip: WINDOWS_ONLY }, () => {
  const root = makeLayout({ exeContent: 'tampered-chromium' });
  const run = runInstaller(root);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr.trimEnd(), REFUSE + 'vendor\\chromium\\win64-1.2.3.4\\chrome-headless-shell-win64\\chrome-headless-shell.exe（SHA-256 与 manifest.entrySha256 不一致，重新 node scripts/fetch-chromium.mjs）');
});

test('缺少 lib/cli.js：拒绝并退出 1', { skip: WINDOWS_ONLY }, () => {
  const root = makeLayout({ cli: false });
  const run = runInstaller(root);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr.trimEnd(), REFUSE + 'lib\\cli.js（先 npm run build）');
});

test('缺少 LICENSE 与 Chromium 许可：拒绝并列出全部缺件', { skip: WINDOWS_ONLY }, () => {
  const root = makeLayout({ license: false, chromiumLicense: false });
  const run = runInstaller(root);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr.trimEnd(), REFUSE + 'LICENSE；vendor\\chromium\\LICENSE.headless_shell（先 node scripts/fetch-chromium.mjs）');
});

test('缺少 manifest.json：拒绝并退出 1', { skip: WINDOWS_ONLY }, () => {
  const root = makeLayout({ manifest: false });
  const run = runInstaller(root);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr.trimEnd(), REFUSE + 'vendor\\chromium\\manifest.json（先 node scripts/fetch-chromium.mjs）');
});

test('manifest 缺少 entry/entrySha256：拒绝并退出 1', { skip: WINDOWS_ONLY }, () => {
  const root = makeLayout({ manifestEntry: '', manifestSha: '' });
  const run = runInstaller(root);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr.trimEnd(), REFUSE + 'vendor\\chromium\\manifest.json（缺少 entry / entrySha256，重新 node scripts/fetch-chromium.mjs）');
});

test('非 -GenerateOnly 缺件同样在调用 ISCC 前拒绝并退出 1', { skip: WINDOWS_ONLY }, () => {
  const root = makeLayout({ exe: false });
  const run = runInstaller(root, []);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr.trimEnd(), REFUSE + 'vendor\\chromium\\win64-1.2.3.4\\chrome-headless-shell-win64\\chrome-headless-shell.exe（Chromium 可执行文件不存在，先 node scripts/fetch-chromium.mjs）');
});
