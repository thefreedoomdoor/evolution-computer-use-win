// tests/fetchChromiumResume.test.ts
// v0.8.0 (计划 5.1): fetch-chromium.mjs 的镜像源切换与 HTTP Range 断点续传。
// 只用 127.0.0.1 本地 HTTP 服务，不联网；成功下载后解压必然失败（压缩包不是真 zip），
// 因此只断言下载阶段：.partial 已校验并 rename 成目标 zip，download.log 记录 Range 偏移。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(REPO_ROOT, 'scripts', 'fetch-chromium.mjs');
const VERSION = '159.0.8154.112';
const PLATFORM = 'win64';
const ARCHIVE_NAME = 'chrome-headless-shell-win64.zip';

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makePayload(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  let seed = 0x1234abcd;
  for (let i = 0; i < size; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    buffer[i] = (seed >>> 16) & 0xff;
  }
  return buffer;
}

interface PreparedOptions {
  sourceUrl: string;
  sha256: string;
  attempts?: number;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

// Copy the script to a temp root and pin SOURCE_URL / ARCHIVE_SHA256 / timing constants to the local server.
function prepareScript(root: string, options: PreparedOptions): string {
  const target = join(root, 'scripts', 'fetch-chromium.mjs');
  mkdirSync(dirname(target), { recursive: true });
  cpSync(SCRIPT, target);
  let source = readFileSync(target, 'utf8');
  source = source.replace(/const SOURCE_URL = .*;/, `const SOURCE_URL = '${options.sourceUrl}';`);
  source = source.replace(/const ARCHIVE_SHA256 = .*;/, `const ARCHIVE_SHA256 = '${options.sha256}';`);
  source = source.replace('const DOWNLOAD_STALL_MS = 30_000;', 'const DOWNLOAD_STALL_MS = 500;');
  source = source.replace('const DOWNLOAD_ATTEMPTS = 3;', `const DOWNLOAD_ATTEMPTS = ${options.attempts ?? 2};`);
  source = source.replace('const RETRY_DELAY_MS = 1000;', 'const RETRY_DELAY_MS = 10;');
  writeFileSync(target, source);
  return target;
}

function runScript(script: string, cwd: string, env: Record<string, string> = {}): Promise<RunResult> {
  return new Promise<RunResult>((resolveRun) => {
    const child = spawn(process.execPath, [script], {
      cwd,
      env: { ...process.env, EVOCU_CHROMIUM_ZIP: '', EVOCU_CHROMIUM_MIRROR: '', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    const killTimer = setTimeout(() => child.kill(), 20_000);
    child.on('close', (code) => { clearTimeout(killTimer); resolveRun({ code, stdout, stderr }); });
  });
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  return address && typeof address === 'object' ? address.port : 0;
}

async function closeServer(server: Server): Promise<void> {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
}

// Send a 200 with the full Content-Length but only a prefix of the body, then close the TCP socket:
// the client sees a truncated body (network failure) while the received prefix is already on disk.
function sendTruncated(res: ServerResponse, payload: Buffer, bytesToSend: number): void {
  res.writeHead(200, {
    'content-type': 'application/zip',
    'content-length': String(payload.length),
    'accept-ranges': 'bytes',
  });
  res.write(payload.subarray(0, bytesToSend), () => {
    res.socket?.end();
  });
}

function assertDownloaded(result: RunResult, destination: string): void {
  assert.equal(result.stdout.includes(`saved ${destination}`), true, result.stdout + result.stderr);
  assert.equal(result.stdout.includes(`archive SHA-256 OK: ${destination}`), true, result.stdout + result.stderr);
  assert.equal(existsSync(destination), true, destination + ' 应已 rename 为最终 zip');
  const downloadDir = dirname(destination);
  assert.deepEqual(readdirSync(downloadDir).filter((name) => name.includes('.partial-')), [], '不应残留 .partial 文件');
}

test('fetch-chromium resume: a dropped transfer resumes with Range: bytes=<N>- and appends the 206 remainder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-fetch-resume-'));
  const payload = makePayload(200_000);
  const half = 100_000;
  const ranges: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    const range = req.headers.range === undefined ? undefined : String(req.headers.range);
    ranges.push(range);
    if (!range) {
      sendTruncated(res, payload, half);
      return;
    }
    const match = /^bytes=(\d+)-$/.exec(range);
    const start = match ? Number(match[1]) : 0;
    res.writeHead(206, {
      'content-type': 'application/zip',
      'content-length': String(payload.length - start),
      'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      'accept-ranges': 'bytes',
    });
    res.end(payload.subarray(start));
  });
  const port = await listen(server);
  try {
    const script = prepareScript(root, {
      sourceUrl: `http://127.0.0.1:${port}/${ARCHIVE_NAME}`,
      sha256: sha256(payload),
    });
    const result = await runScript(script, root);
    const destination = join(root, 'artifacts', 'chromium-download', ARCHIVE_NAME);
    assert.equal(ranges.length, 2, JSON.stringify({ ranges, code: result.code, stdout: result.stdout, stderr: result.stderr }));
    assert.equal(ranges[0], undefined);
    assert.equal(ranges[1], `bytes=${half}-`);
    assertDownloaded(result, destination);
    assert.equal(readFileSync(destination).equals(payload), true, '断点续传后内容应与完整 payload 逐字节一致');
    const log = readFileSync(join(dirname(destination), 'download.log'), 'utf8');
    assert.equal(log.includes('attempt failed'), true, log);
    assert.equal(log.includes(`range=bytes=${half}-`), true, log);
    assert.equal(log.includes(`offset=${half} total=${payload.length} mode=append`), true, log);
    assert.equal(log.includes(`response 206 after`), true, log);
    assert.equal(log.includes(`saved ${destination}`), true, log);
  } finally {
    await closeServer(server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetch-chromium resume: a server that ignores Range (200) rewrites the partial from byte 0', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-fetch-ignore-range-'));
  const payload = makePayload(180_000);
  const half = 90_000;
  const ranges: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    const range = req.headers.range === undefined ? undefined : String(req.headers.range);
    ranges.push(range);
    if (!range) {
      sendTruncated(res, payload, half);
      return;
    }
    // Ignore Range on purpose: reply 200 with the complete body.
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(payload.length) });
    res.end(payload);
  });
  const port = await listen(server);
  try {
    const script = prepareScript(root, {
      sourceUrl: `http://127.0.0.1:${port}/${ARCHIVE_NAME}`,
      sha256: sha256(payload),
    });
    const result = await runScript(script, root);
    const destination = join(root, 'artifacts', 'chromium-download', ARCHIVE_NAME);
    assert.equal(ranges.length, 2, JSON.stringify({ ranges, code: result.code, stdout: result.stdout, stderr: result.stderr }));
    assert.equal(ranges[1], `bytes=${half}-`);
    assertDownloaded(result, destination);
    assert.equal(readFileSync(destination).equals(payload), true, '服务器忽略 Range 时应截断重写，不能把前缀拼两遍');
    const log = readFileSync(join(dirname(destination), 'download.log'), 'utf8');
    assert.equal(log.includes(`range=bytes=${half}-`), true, log);
    assert.equal(log.includes(`offset=0 total=${payload.length} mode=rewrite`), true, log);
    assert.equal(log.includes('response 200 after'), true, log);
  } finally {
    await closeServer(server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetch-chromium resume: HTTP 416 treats the existing partial as complete and goes to the SHA-256 check', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-fetch-416-'));
  const full = makePayload(200_000);
  const delivered = 80_000;
  const firstPart = Buffer.from(full.subarray(0, delivered));
  const ranges: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    const range = req.headers.range === undefined ? undefined : String(req.headers.range);
    ranges.push(range);
    if (!range) {
      // Client receives the first part, then the connection drops before Content-Length is satisfied.
      sendTruncated(res, full, delivered);
      return;
    }
    res.writeHead(416, { 'content-range': `bytes */${full.length}`, 'content-length': '0' });
    res.end();
  });
  const port = await listen(server);
  try {
    const script = prepareScript(root, {
      sourceUrl: `http://127.0.0.1:${port}/${ARCHIVE_NAME}`,
      sha256: sha256(firstPart),
    });
    const result = await runScript(script, root);
    const destination = join(root, 'artifacts', 'chromium-download', ARCHIVE_NAME);
    assert.equal(ranges.length, 2, JSON.stringify({ ranges, code: result.code, stdout: result.stdout, stderr: result.stderr }));
    assert.equal(ranges[0], undefined);
    assert.equal(ranges[1], `bytes=${delivered}-`);
    assertDownloaded(result, destination);
    assert.equal(readFileSync(destination).equals(firstPart), true, '416 后应直接用现有 .partial 校验并 rename');
    const log = readFileSync(join(dirname(destination), 'download.log'), 'utf8');
    assert.equal(log.includes(`response 416 after`), true, log);
    assert.equal(log.includes(`range=bytes=${delivered}-`), true, log);
    assert.equal(log.includes('(treated as complete)'), true, log);
  } finally {
    await closeServer(server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetch-chromium mirror: EVOCU_CHROMIUM_MIRROR template is expanded and a SHA mismatch falls back to the next source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-fetch-mirror-fallback-'));
  const good = makePayload(120_000);
  const bad = Buffer.from('this mirror serves the wrong bytes');
  const mirrorPaths: string[] = [];
  const mirror = createServer((req, res) => {
    mirrorPaths.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(bad.length) });
    res.end(bad);
  });
  const source = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(good.length) });
    res.end(good);
  });
  const mirrorPort = await listen(mirror);
  const sourcePort = await listen(source);
  try {
    const sourceUrl = `http://127.0.0.1:${sourcePort}/${ARCHIVE_NAME}`;
    const script = prepareScript(root, { sourceUrl, sha256: sha256(good) });
    const result = await runScript(script, root, {
      EVOCU_CHROMIUM_MIRROR: `http://127.0.0.1:${mirrorPort}/{version}/{platform}/{archive}`,
    });
    const destination = join(root, 'artifacts', 'chromium-download', ARCHIVE_NAME);
    assert.deepEqual(mirrorPaths, [`/${VERSION}/${PLATFORM}/${ARCHIVE_NAME}`]);
    assertDownloaded(result, destination);
    assert.equal(readFileSync(destination).equals(good), true);
    assert.equal(result.stdout.includes('source env-mirror failed: archive SHA-256 不符'), true, result.stdout + result.stderr);
    const log = readFileSync(join(dirname(destination), 'download.log'), 'utf8');
    assert.equal(log.includes(`request http://127.0.0.1:${mirrorPort}/${VERSION}/${PLATFORM}/${ARCHIVE_NAME} (env-mirror)`), true, log);
    assert.equal(log.includes('source env-mirror failed: archive SHA-256 不符'), true, log);
    assert.equal(log.includes('source switch: env-mirror -> source'), true, log);
    assert.equal(log.includes(`saved ${destination} from ${sourceUrl} (200)`), true, log);
  } finally {
    await closeServer(mirror);
    await closeServer(source);
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetch-chromium mirror: EVOCU_CHROMIUM_MIRROR base directory expands to <base>/<version>/<platform>/<archive>', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-fetch-mirror-base-'));
  const good = makePayload(90_000);
  const paths: string[] = [];
  const mirror = createServer((req, res) => {
    paths.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(good.length) });
    res.end(good);
  });
  const port = await listen(mirror);
  try {
    const script = prepareScript(root, {
      sourceUrl: 'http://127.0.0.1:9/never-contacted',
      sha256: sha256(good),
    });
    const result = await runScript(script, root, {
      EVOCU_CHROMIUM_MIRROR: `http://127.0.0.1:${port}/base/`,
    });
    const destination = join(root, 'artifacts', 'chromium-download', ARCHIVE_NAME);
    assert.deepEqual(paths, [`/base/${VERSION}/${PLATFORM}/${ARCHIVE_NAME}`]);
    assertDownloaded(result, destination);
    assert.equal(readFileSync(destination).equals(good), true);
    const log = readFileSync(join(dirname(destination), 'download.log'), 'utf8');
    assert.equal(log.includes(`request http://127.0.0.1:${port}/base/${VERSION}/${PLATFORM}/${ARCHIVE_NAME} (env-mirror)`), true, log);
    assert.equal(log.includes('source switch'), false, log);
  } finally {
    await closeServer(mirror);
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetch-chromium mirror: when every source fails the error lists each source reason and cleans the partial file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-fetch-all-fail-'));
  const bad = Buffer.from('mirror wrong bytes');
  const mirror = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(bad.length) });
    res.end(bad);
  });
  const source = createServer((_req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain', 'content-length': '5' });
    res.end('oops!');
  });
  const mirrorPort = await listen(mirror);
  const sourcePort = await listen(source);
  try {
    const sourceUrl = `http://127.0.0.1:${sourcePort}/${ARCHIVE_NAME}`;
    const mirrorUrl = `http://127.0.0.1:${mirrorPort}/${VERSION}/${PLATFORM}/${ARCHIVE_NAME}`;
    const script = prepareScript(root, { sourceUrl, sha256: sha256(makePayload(20_000)) });
    const result = await runScript(script, root, {
      EVOCU_CHROMIUM_MIRROR: `http://127.0.0.1:${mirrorPort}/{version}/{platform}/{archive}`,
    });
    const destination = join(root, 'artifacts', 'chromium-download', ARCHIVE_NAME);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.equal(result.stderr.includes(`所有下载源都失败（2 个源）：${mirrorUrl}：archive SHA-256 不符`), true, result.stderr);
    assert.equal(result.stderr.includes(`；${sourceUrl}：下载失败：HTTP 500 Internal Server Error`), true, result.stderr);
    assert.equal(existsSync(destination), false, '全源失败不应留下目标 zip');
    const downloadDir = dirname(destination);
    assert.deepEqual(readdirSync(downloadDir).filter((name) => name.includes('.partial-')), [], '全源失败应清理 .partial 文件');
    const log = readFileSync(join(downloadDir, 'download.log'), 'utf8');
    assert.equal(log.includes('source env-mirror failed: archive SHA-256 不符'), true, log);
    assert.equal(log.includes('source switch: env-mirror -> source'), true, log);
    assert.equal(log.includes('attempt 2 failed: 下载失败：HTTP 500 Internal Server Error'), true, log);
    assert.equal(log.includes('source source failed: 下载失败：HTTP 500 Internal Server Error'), true, log);
    assert.equal(result.stdout.includes('download attempt 2 failed: 下载失败：HTTP 500 Internal Server Error'), true, result.stdout);
  } finally {
    await closeServer(mirror);
    await closeServer(source);
    rmSync(root, { recursive: true, force: true });
  }
});