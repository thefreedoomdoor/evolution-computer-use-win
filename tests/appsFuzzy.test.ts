// tests/appsFuzzy.test.ts
// App-name resolution for how people actually type: verb prefixes (打开微信), and misspellings. Pure index lookups.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveApp, stripVerb, normalizeName } from '../src/apps/library.ts';
import type { AppEntry, AppIndex } from '../src/apps/index.ts';

const entry = (patch: Partial<AppEntry> & { name: string; id: string }): AppEntry =>
  ({ lastSeen: '2026-01-01T00:00:00.000Z', exists: true, source: 'start-apps', ...patch });
const index = (apps: AppEntry[]): AppIndex => ({
  version: 1, updatedAt: '2026-01-01T00:00:00.000Z', machine: 'test',
  scan: { mode: 'incremental', startedAt: '', finishedAt: '', durationMs: 0, dirsScanned: 0, exeFound: 0, appEntries: apps.length },
  apps, dirs: {},
});
const apps = index([
  entry({ name: '微信', id: 'wx' }),
  entry({ name: 'Google Chrome', id: 'chrome', exe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' }),
  entry({ name: '哔哩哔哩', id: 'bili' }),
  entry({ name: '记事本', id: 'notepad', exe: 'C:\\Windows\\notepad.exe' }),
]);

// --- positive: verb prefixes are stripped ---

test('stripVerb removes Chinese command prefixes, keeping the app name', () => {
  for (const phrase of ['打开微信', '帮我打开微信', '请开启微信', '启动微信', '运行微信', '开一下微信', '用微信']) {
    assert.equal(stripVerb(phrase), '微信', phrase);
  }
});

test('stripVerb removes English command prefixes', () => {
  assert.equal(stripVerb('open spotify'), 'spotify');
  assert.equal(stripVerb('launch the app Discord'), 'Discord');
  assert.equal(stripVerb('start Chrome'), 'Chrome');
});

test('resolveApp finds an app through the verb prefix', () => {
  assert.equal(resolveApp('打开微信', apps)?.id, 'wx');
  assert.equal(resolveApp('帮我开一下微信', apps)?.id, 'wx');
  assert.equal(resolveApp('启动哔哩哔哩', apps)?.id, 'bili');
  assert.equal(resolveApp('open chrome', apps)?.id, 'chrome');
});

// --- boundary: fuzzy closeness finds near-misses but not strangers ---

test('a slightly misspelt name still resolves to the right app', () => {
  assert.equal(resolveApp('微信x', apps)?.id, 'wx', 'one extra trailing char is close enough');
  assert.equal(resolveApp('googel chrome', apps)?.id, 'chrome', 'a transposed pair is close enough');
});

test('an unrelated name resolves to nothing rather than a wrong app', () => {
  assert.equal(resolveApp('计算器', apps), undefined, '计算器 is not close to any listed app');
  assert.equal(resolveApp('steam', apps), undefined);
});

// --- refusal / edge ---

test('an empty or whitespace query resolves to nothing', () => {
  assert.equal(resolveApp('', apps), undefined);
  assert.equal(resolveApp('   ', apps), undefined);
});

test('stripVerb leaves a bare name untouched', () => {
  assert.equal(stripVerb('微信'), '微信');
  assert.equal(stripVerb('Google Chrome'), 'Google Chrome');
});

test('normalizeName is unchanged for callers that depend on it', () => {
  assert.equal(normalizeName('Google-Chrome_X'), 'googlechromex');
  assert.equal(normalizeName('微信'), '微信');
});
