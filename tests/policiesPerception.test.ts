// tests/policiesPerception.test.ts
// M4: a per-app policy may also say how to read the program (uia / screenshot / the agent's own browser). Old files
// without it still parse; a bad value is dropped; inspect_window surfaces the policy as advice.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPolicyCeiling, forgetPolicies, parsePolicies, PolicyCeilingError, policyMode, policyPerception } from '../src/policies.ts';
import { inspectWindow } from '../src/desktop/inspect.ts';
import type { Listed } from '../src/desktop/desktop.ts';

test('parsePolicies keeps a valid perception, drops a bad one, and still reads an old file without it', () => {
  const parsed = parsePolicies({ apps: [
    { match: 'exe:notepad.exe', label: '记事本', mode: 'background', perception: 'uia' },
    { match: 'exe:evil.exe', label: 'x', mode: 'background', perception: 'ocr' },
    { match: 'app:Old', label: '旧', mode: 'foreground' },
  ] });
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0]!.perception, 'uia');
  assert.equal('perception' in parsed[1]!, false, 'an unknown perception is dropped, not guessed');
  assert.equal('perception' in parsed[2]!, false, 'a policy without perception is fine (old file)');
});

test('parsePolicies accepts the session mode and drops an unknown one', () => {
  const parsed = parsePolicies({ apps: [
    { match: 'exe:game.exe', label: '游戏', mode: 'session' },
    { match: 'app:Old', label: '旧', mode: 'foreground' },
    { match: 'exe:bad.exe', label: '坏', mode: 'screen' },
  ] });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.mode, 'session');
  assert.equal(parsed[1]!.mode, 'foreground');
});

test('policyPerception reads the file and matches exe/app case-insensitively, else nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-policies-'));
  const file = join(dir, 'app-policies.json');
  writeFileSync(file, JSON.stringify({ apps: [
    { match: 'exe:notepad.exe', label: '记事本', mode: 'background', perception: 'uia' },
    { match: 'app:Browser', label: 'b', mode: 'background', perception: 'browser' },
  ] }), 'utf8');
  process.env.EVOCU_POLICIES_FILE = file;
  forgetPolicies();
  try {
    assert.equal(policyPerception({ exe: 'notepad.exe' }), 'uia');
    assert.equal(policyPerception({ exe: 'NOTEPAD' }), 'uia', 'exe without .exe still matches');
    assert.equal(policyPerception({ app: 'browser' }), 'browser', 'app names match case-insensitively');
    assert.equal(policyPerception({ exe: 'other.exe' }), undefined, 'no match, no perception');
  } finally {
    delete process.env.EVOCU_POLICIES_FILE;
    forgetPolicies();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('policyMode reads a session override, and a legacy file without session still matches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-policies-'));
  const file = join(dir, 'app-policies.json');
  writeFileSync(file, JSON.stringify({ apps: [
    { match: 'exe:game.exe', label: '游戏', mode: 'session' },
    { match: 'exe:notepad.exe', label: '记事本', mode: 'background' },
    { match: 'app:Old', label: '旧', mode: 'foreground' },
  ] }), 'utf8');
  process.env.EVOCU_POLICIES_FILE = file;
  forgetPolicies();
  try {
    assert.equal(policyMode({ exe: 'game.exe' }), 'session');
    assert.equal(policyMode({ exe: 'GAME.EXE' }), 'session');
    assert.equal(policyMode({ exe: 'notepad.exe' }), 'background');
    assert.equal(policyMode({ app: 'old' }), 'foreground');
    assert.equal(policyMode({ exe: 'other.exe' }), undefined);
  } finally {
    delete process.env.EVOCU_POLICIES_FILE;
    forgetPolicies();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspect_window surfaces the policy perception as a line of advice', async () => {
  const win: Listed = { hwnd: 1, owner: 0, pid: 1, exe: 'notepad.exe', title: '记事本', minimized: false, width: 800, height: 600 };
  const text = await inspectWindow({}, {
    windows: async () => [win],
    call: async op => op === 'class' ? { className: 'Notepad' } : { elements: [{ ref: '1/0', role: 'button', name: '确定' }] },
    perception: () => 'uia',
  });
  assert.match(text, /按你的应用策略，这个程序该用 无障碍文字（uia）。/);
});

test('parsePolicies keeps valid maxMode and checkPolicyCeiling blocks silent escalation', () => {
  const parsed = parsePolicies({ apps: [
    { match: 'exe:notepad.exe', label: '记事本', mode: 'background', maxMode: 'session' },
    { match: 'exe:bad.exe', label: '坏', mode: 'background', maxMode: 'admin' },
  ] });
  assert.equal(parsed[0]!.maxMode, 'session');
  assert.equal('maxMode' in parsed[1]!, false);

  assert.doesNotThrow(() => checkPolicyCeiling(parsed[0], 'background'));
  assert.doesNotThrow(() => checkPolicyCeiling(parsed[0], 'session'));
  assert.throws(
    () => checkPolicyCeiling(parsed[0], 'foreground'),
    (error: unknown) => {
      assert.equal(error instanceof PolicyCeilingError, true);
      assert.equal((error as PolicyCeilingError).code, 'POLICY_CEILING_EXCEEDED');
      assert.match((error as PolicyCeilingError).message, /POLICY_CEILING_EXCEEDED/);
      assert.match((error as PolicyCeilingError).message, /session/);
      assert.match((error as PolicyCeilingError).message, /foreground/);
      return true;
    },
  );
});
