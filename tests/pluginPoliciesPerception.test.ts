// tests/pluginPoliciesPerception.test.ts
// Plugin side (DSH settings page) of M4: /policies must round-trip a per-app perception hint, and reject a bad value.
import assert from 'node:assert/strict';
import test from 'node:test';
// Tests a plain-JS plugin module that has no .d.ts; the runtime is fine, only tsc needs the hint.
// @ts-expect-error -- plugin/lib/settings.js is ESM JavaScript without type declarations
import { parsePolicies, preservePolicyMaxMode, validatePoliciesPayload } from '../plugin/lib/settings.js';

test('plugin parsePolicies keeps a valid perception, drops a bad one, and old files still parse', () => {
  const parsed = parsePolicies({ apps: [
    { match: 'exe:notepad.exe', label: '记事本', mode: 'background', perception: 'uia' },
    { match: 'exe:evil.exe', label: 'x', mode: 'background', perception: 'ocr' },
    { match: 'app:Old', label: '旧', mode: 'foreground' },
  ] });
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0]!.perception, 'uia');
  assert.equal('perception' in parsed[1]!, false, 'an unknown perception is dropped, not guessed');
  assert.equal('perception' in parsed[2]!, false, 'a policy without perception still parses');
});

test('plugin parsePolicies accepts the session mode and drops an unknown one', () => {
  const parsed = parsePolicies({ apps: [
    { match: 'exe:game.exe', label: '游戏', mode: 'session' },
    { match: 'exe:notepad.exe', label: '记事本', mode: 'background' },
    { match: 'exe:bad.exe', label: '坏', mode: 'screen' },
  ] });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.mode, 'session');
  assert.equal(parsed[1]!.mode, 'background');
});

test('plugin validatePoliciesPayload accepts a perception and rejects an unknown one', () => {
  const ok = validatePoliciesPayload({ version: 1, apps: [{ match: 'exe:notepad.exe', mode: 'background', perception: 'browser' }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.apps[0]!.perception, 'browser');
  const bad = validatePoliciesPayload({ version: 1, apps: [{ match: 'exe:notepad.exe', mode: 'background', perception: 'ocr' }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.message, '第 1 条策略的 perception 只能是 uia/screen/browser（或留空）');
});

test('plugin validatePoliciesPayload accepts session and rejects an unknown mode with the exact message', () => {
  const ok = validatePoliciesPayload({ version: 1, apps: [{ match: 'exe:game.exe', mode: 'session' }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.apps[0]!.mode, 'session');
  const bad = validatePoliciesPayload({ version: 1, apps: [{ match: 'exe:game.exe', mode: 'screen' }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.message, '第 1 条策略的 mode 只能是 foreground、background 或 session');
});

test('plugin parsePolicies keeps a valid maxMode, drops a bad one, and old files still parse', () => {
  const parsed = parsePolicies({ apps: [
    { match: 'exe:Weixin.exe', label: '微信', mode: 'foreground', maxMode: 'background' },
    { match: 'exe:evil.exe', label: 'x', mode: 'background', maxMode: 'root' },
    { match: 'app:Old', label: '旧', mode: 'foreground' },
  ] });
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0]!.maxMode, 'background');
  assert.equal('maxMode' in parsed[1]!, false, 'an unknown maxMode is dropped, not guessed');
  assert.equal('maxMode' in parsed[2]!, false, 'a policy without maxMode still parses');
});

test('plugin validatePoliciesPayload accepts a maxMode and rejects an unknown one with the exact message', () => {
  const ok = validatePoliciesPayload({ version: 1, apps: [{ match: 'exe:Weixin.exe', mode: 'foreground', maxMode: 'session' }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.apps[0]!.maxMode, 'session');
  const blank = validatePoliciesPayload({ version: 1, apps: [{ match: 'exe:Weixin.exe', mode: 'foreground', maxMode: null }] });
  assert.equal(blank.ok, true);
  assert.equal('maxMode' in blank.value.apps[0]!, false, 'null clears nothing and round-trips as absent');
  const bad = validatePoliciesPayload({ version: 1, apps: [{ match: 'exe:Weixin.exe', mode: 'foreground', maxMode: 'admin' }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.message, '第 1 条策略的 maxMode 只能是 foreground、background 或 session（或留空）');
});

test('preservePolicyMaxMode backfills a missing maxMode from the old file by match, case-insensitively', () => {
  const existing = { apps: [
    { match: 'exe:Weixin.exe', label: '微信', mode: 'foreground', maxMode: 'background' },
    { match: 'title:记事本', label: '记事本', mode: 'background', maxMode: 'session' },
  ] };
  const incoming = { version: 1, apps: [
    { match: 'exe:weixin.exe', label: '微信', mode: 'session' },
    { match: 'title:记事本', label: '记事本', mode: 'background', maxMode: 'foreground' },
    { match: 'exe:new.exe', label: '新', mode: 'background' },
  ] };
  const merged = preservePolicyMaxMode(incoming, existing);
  assert.equal(merged.apps.length, 3);
  assert.equal(merged.apps[0]!.maxMode, 'background', 'an omitted maxMode is kept from the old entry');
  assert.equal(merged.apps[1]!.maxMode, 'foreground', 'an explicit new maxMode wins');
  assert.equal('maxMode' in merged.apps[2]!, false, 'a brand-new entry has no maxMode to keep');
});

test('preservePolicyMaxMode never resurrects a removed policy or invents maxMode for an unrelated match', () => {
  const existing = { apps: [{ match: 'exe:Weixin.exe', label: '微信', mode: 'foreground', maxMode: 'background' }] };
  const merged = preservePolicyMaxMode({ version: 1, apps: [] }, existing);
  assert.deepEqual(merged, { version: 1, apps: [] });
});
