// tests/l3.test.ts
// L3 前台授权：超时默认拒绝、用户拒绝、会话级授权绑定 target+action、安全桌面拒绝、执行后恢复与审计事件。
// 全部用假对象（假时钟、假提示音、假审批、假 audit），不弹窗、不联网。
import assert from 'node:assert/strict';
 import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { AuditEntry, AuditSink } from '../src/audit.ts';
import {
  L3Error, createExplicitConfirmAuthorizer, createL3Authorizer,
  type L3ApprovalResult, type L3Request,
} from '../src/desktop/l3.ts';

function fakeAudit(): { entries: AuditEntry[]; sink: AuditSink } {
  const entries: AuditEntry[] = [];
  const sink: AuditSink = { record: entry => { entries.push(entry); }, screenshots: () => false };
  return { entries, sink };
}

const TARGET = { exe: 'notepad.exe', hwnd: 42 };
const REQUEST: L3Request = { target: TARGET, action: 'click', scope: 'once' };

const played = async () => ({ played: true });

test('a timeout is a default denial: L3_AUTH_TIMEOUT, decidedBy timeout, no execution', async () => {
  const seen: { timeoutMs: number; visualFallback: boolean; targetLabel: string }[] = [];
  const auth = createL3Authorizer({
    now: () => 1_700_000_000_000,
    playAlert: played,
    requestApproval: async info => { seen.push({ timeoutMs: info.timeoutMs, visualFallback: info.visualFallback, targetLabel: info.targetLabel }); return { decision: 'timeout' }; },
  });
  const decision = await auth.request(REQUEST);
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, 'L3_AUTH_TIMEOUT');
  assert.equal(decision.decidedBy, 'timeout');
  assert.equal(decision.scope, 'once');
  assert.equal(decision.message, '授权超时（15000ms），默认拒绝：click → notepad.exe · hwnd=42');
  assert.equal(decision.at, new Date(1_700_000_000_000).toISOString());
  assert.match(decision.requestId, /^l3-1700000000000-1-[0-9a-f]{6}$/);
  assert.equal(decision.soundPlayed, true);
  assert.equal(decision.visualFallback, false);
  assert.deepEqual(seen, [{ timeoutMs: 15000, visualFallback: false, targetLabel: 'notepad.exe · hwnd=42' }]);

  let ran = false;
  await assert.rejects(auth.execute(REQUEST, async () => { ran = true; return 'x'; }), (error: unknown) => {
    assert.ok(error instanceof L3Error);
    assert.equal(error.code, 'L3_AUTH_TIMEOUT');
    assert.equal(error.decision?.code, 'L3_AUTH_TIMEOUT');
    return true;
  });
  assert.equal(ran, false, 'a timeout must not run the input');
});

test('a per-request timeout overrides the default and is shown in the denial message', async () => {
  const auth = createL3Authorizer({ now: () => 1000, timeoutMs: 30_000, playAlert: played, requestApproval: async () => ({ decision: 'timeout' }) });
  const decision = await auth.request({ ...REQUEST, timeoutMs: 50 });
  assert.equal(decision.code, 'L3_AUTH_TIMEOUT');
  assert.equal(decision.message, '授权超时（50ms），默认拒绝：click → notepad.exe · hwnd=42');
});

test('a user denial is L3_AUTH_DENIED and never runs the action', async () => {
  let asked = 0;
  const auth = createL3Authorizer({
    now: () => 1000,
    playAlert: played,
    requestApproval: async () => { asked++; return { decision: 'deny' }; },
  });
  const decision = await auth.request(REQUEST);
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, 'L3_AUTH_DENIED');
  assert.equal(decision.decidedBy, 'user');
  assert.equal(decision.message, '用户拒绝了前台授权：click → notepad.exe · hwnd=42');
  assert.equal(asked, 1);
  assert.equal(auth.hasGrant({ target: TARGET, action: 'click' }), false);

  let ran = false;
  await assert.rejects(auth.execute(REQUEST, async () => { ran = true; }), (error: unknown) => error instanceof L3Error && error.code === 'L3_AUTH_DENIED');
  assert.equal(ran, false);
});

test('a cancelled prompt is L3_AUTH_CANCELLED and an unavailable prompt is L3_AUTH_UNAVAILABLE', async () => {
  const cancelled = createL3Authorizer({ now: () => 1000, playAlert: played, requestApproval: async () => ({ decision: 'cancelled' }) });
  const c = await cancelled.request(REQUEST);
  assert.equal(c.code, 'L3_AUTH_CANCELLED');
  assert.equal(c.message, '用户取消了授权：click');

  const broken = createL3Authorizer({
    now: () => 1000,
    playAlert: played,
    requestApproval: async () => { throw new Error('通知端点不可用'); },
  });
  const u = await broken.request(REQUEST);
  assert.equal(u.allowed, false);
  assert.equal(u.code, 'L3_AUTH_UNAVAILABLE');
  assert.equal(u.message, '授权通知不可用，已拒绝前台输入。');
});

test('a session grant is bound to target + action and is reused without asking again', async () => {
  let asked = 0;
  let t = 1_700_000_000_000;
  const auth = createL3Authorizer({
    now: () => t,
    sessionTtlMs: 60_000,
    playAlert: played,
    requestApproval: async () => { asked++; return { decision: 'allow', scope: 'session' } as L3ApprovalResult; },
  });
  const target = { exe: 'Notepad.exe', hwnd: 7, title: '无标题 - 记事本' };
  const first = await auth.request({ target, action: 'click', scope: 'session' });
  assert.equal(first.allowed, true);
  assert.equal(first.code, 'L3_AUTH_ALLOWED');
  assert.equal(first.decidedBy, 'user');
  assert.equal(first.scope, 'session');
  assert.equal(first.message, '用户已授权（会话级）：click → Notepad.exe · 无标题 - 记事本 · hwnd=7');
  assert.equal(asked, 1);
  assert.equal(auth.hasGrant({ target, action: 'click' }), true);
  assert.equal(auth.hasGrant({ target, action: 'type' }), false, 'another action is not granted');

  const again = await auth.request({ target: { ...target }, action: 'click', scope: 'session' });
  assert.equal(again.allowed, true);
  assert.equal(again.decidedBy, 'session-grant');
  assert.equal(again.scope, 'session');
  assert.equal(asked, 1, 'the session grant answers without a new prompt');
  assert.match(again.message, /^沿用会话级授权（l3-\d+-1-/);

  const otherAction = await auth.request({ target, action: 'type', scope: 'session' });
  assert.equal(otherAction.decidedBy, 'user');
  assert.equal(asked, 2, 'a different action needs a new prompt');

  const otherTarget = await auth.request({ target: { ...target, hwnd: 8 }, action: 'click', scope: 'session' });
  assert.equal(otherTarget.decidedBy, 'user');
  assert.equal(asked, 3, 'a different target needs a new prompt');

  auth.clearGrants();
  assert.equal(auth.hasGrant({ target, action: 'click' }), false);
});

test('a session grant expires after sessionTtlMs', async () => {
  let t = 10_000;
  let asked = 0;
  const auth = createL3Authorizer({
    now: () => t,
    sessionTtlMs: 100,
    playAlert: played,
    requestApproval: async () => { asked++; return { decision: 'allow', scope: 'session' }; },
  });
  const target = { exe: 'notepad.exe', hwnd: 1 };
  await auth.request({ target, action: 'click', scope: 'session' });
  t += 99;
  assert.equal(auth.hasGrant({ target, action: 'click' }), true);
  t += 1;
  assert.equal(auth.hasGrant({ target, action: 'click' }), false);
  const after = await auth.request({ target, action: 'click', scope: 'session' });
  assert.equal(after.decidedBy, 'user');
  assert.equal(asked, 2);
});

test('a session-scope approval from a once request stays one-time: no grant is stored', async () => {
  const auth = createL3Authorizer({ now: () => 1000, playAlert: played, requestApproval: async () => ({ decision: 'allow', scope: 'session' }) });
  const d = await auth.request({ target: TARGET, action: 'click', scope: 'once' });
  assert.equal(d.allowed, true);
  assert.equal(d.scope, 'once');
  assert.equal(d.message, '用户已授权（一次性）：click → notepad.exe · hwnd=42');
  assert.equal(auth.hasGrant({ target: TARGET, action: 'click' }), false);
});

test('secure-desktop targets are refused by policy before any prompt or alert', async () => {
  let asked = 0;
  let alerts = 0;
  const audit = fakeAudit();
  const auth = createL3Authorizer({
    audit: audit.sink,
    now: () => 1000,
    playAlert: async () => { alerts++; return { played: true }; },
    requestApproval: async () => { asked++; return { decision: 'allow', scope: 'once' }; },
  });
  const targets = [{ exe: 'LogonUI.exe' }, { exe: 'consent.exe' }, { title: '用户账户控制' }, { title: 'Windows Security' }];
  for (const target of targets) {
    const decision = await auth.request({ target, action: 'click', scope: 'once' });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, 'L3_SECURE_DESKTOP');
    assert.equal(decision.decidedBy, 'policy');
    assert.equal(decision.message, '锁屏、安全桌面、UAC 弹窗或登录界面不允许前台输入。');
  }
  assert.equal(asked, 0, 'never ask the user about a secure desktop');
  assert.equal(alerts, 0, 'no alert for a secure desktop');
  assert.deepEqual(audit.entries.map(entry => entry.action), ['l3-request', 'l3-decision', 'l3-request', 'l3-decision', 'l3-request', 'l3-decision', 'l3-request', 'l3-decision']);
  assert.equal(audit.entries[1]!.ok, false);

  const hooked = createL3Authorizer({ now: () => 1000, playAlert: played, secureDesktop: async () => true, requestApproval: async () => { asked++; return { decision: 'allow', scope: 'once' }; } });
  const blocked = await hooked.request(REQUEST);
  assert.equal(blocked.code, 'L3_SECURE_DESKTOP');
  assert.equal(asked, 0);
});

test('execute captures a snapshot, restores the state and records the audit trail in order', async () => {
  const { entries, sink } = fakeAudit();
  let t = 1_700_000_000_000;
  const snapshot = { foreground: 42, focus: 43, cursor: [1, 2] as number[], clipboard: { present: false, text: null } };
  let restoredWith: unknown;
  const auth = createL3Authorizer({
    audit: sink,
    now: () => t,
    playAlert: played,
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    captureState: async () => snapshot,
    restoreState: async state => { restoredWith = state; return { foreground: true, cursor: true }; },
  });
  const outcome = await auth.execute({ ...REQUEST, reason: '确认弹窗' }, async () => 'done');
  assert.equal(outcome.result, 'done');
  assert.equal(outcome.decision.allowed, true);
  assert.equal(outcome.decision.code, 'L3_AUTH_ALLOWED');
  assert.deepEqual(outcome.restore, { ok: true, detail: '前台窗口、鼠标已恢复' }, 'only the items the helper really restored are claimed');
  assert.equal(restoredWith, snapshot);

  assert.deepEqual(entries.map(entry => entry.action), ['l3-request', 'l3-alert', 'l3-decision', 'l3-execute-start', 'l3-execute-end', 'l3-restore']);
  for (const entry of entries) { assert.equal(entry.tool, 'desktop'); assert.equal(entry.mode, 'l3'); }
  assert.equal(entries[0]!.result, '请求前台授权：动作 click，目标 notepad.exe · hwnd=42，范围 once');
  assert.equal(entries[0]!.reason, '确认弹窗');
  assert.equal(entries[0]!.app, 'notepad.exe');
  assert.equal(entries[0]!.exe, 'notepad.exe');
  assert.equal(entries[0]!.hwnd, 42);
  assert.equal(entries[1]!.result, '已播放前台授权提示音');
  assert.equal(entries[1]!.ok, true);
  assert.equal(entries[2]!.result, '用户已授权（一次性）：click → notepad.exe · hwnd=42');
  assert.equal(entries[3]!.result, '开始执行：click → notepad.exe · hwnd=42');
  assert.equal(entries[4]!.result, '执行完成（0ms）');
  assert.equal(entries[4]!.ok, true);
  assert.equal(entries[5]!.result, '前台窗口、鼠标已恢复');
  assert.equal(entries[5]!.ok, true);
});

test('execute reports a partial restore, clipboard notes and a restore exception without losing the result', async () => {
  const { entries, sink } = fakeAudit();
  const partial = createL3Authorizer({
    audit: sink, now: () => 1000, playAlert: played,
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    captureState: async () => ({ focus: 1, clipboard: { present: false, text: null, format: 'other' } }),
    restoreState: async () => ({ foreground: false, cursor: true, clipboard: false, notes: ['clipboard-non-text'] }),
  });
  const outcome = await partial.execute(REQUEST, async () => 7);
  assert.equal(outcome.result, 7);
  assert.deepEqual(outcome.restore, { ok: false, detail: '部分现场未恢复：前台窗口、剪贴板（快照时剪贴板是非文本内容（图片、文件等），无法还原）；已恢复：鼠标' });
  assert.equal(entries.find(entry => entry.action === 'l3-restore')!.ok, false);

  const throwing = createL3Authorizer({
    now: () => 1000, playAlert: played,
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    captureState: async () => ({}),
    restoreState: async () => { throw new Error('恢复失败'); },
  });
  const second = await throwing.execute(REQUEST, async () => 'ok');
  assert.equal(second.result, 'ok');
  assert.deepEqual(second.restore, { ok: false, detail: '恢复现场失败：恢复失败' });
});

test('a snapshot failure after approval refuses the action with L3_SNAPSHOT_FAILED and never runs it', async () => {
  const { entries, sink } = fakeAudit();
  let asked = 0, ran = false;
  const auth = createL3Authorizer({
    audit: sink, now: () => 1000, playAlert: played,
    captureState: async () => { throw new Error('没有前台窗口'); },
    requestApproval: async () => { asked++; return { decision: 'allow', scope: 'once' }; },
  });
  await assert.rejects(auth.execute(REQUEST, async () => { ran = true; return 'never'; }), (error: unknown) => {
    assert.ok(error instanceof L3Error);
    assert.equal(error.code, 'L3_SNAPSHOT_FAILED');
    assert.equal(error.decision?.allowed, true);
    assert.match(error.message, /^\[L3_SNAPSHOT_FAILED\] 无法保存当前前台现场，未执行前台输入：没有前台窗口$/);
    return true;
  });
  assert.equal(asked, 1, 'the snapshot is taken after the user approved');
  assert.equal(ran, false, 'a snapshot failure never runs the input');
  assert.deepEqual(entries.map(entry => entry.action), ['l3-request', 'l3-alert', 'l3-decision', 'l3-snapshot']);
  assert.equal(entries[3]!.ok, false);
  assert.equal(entries[3]!.result, '无法保存前台现场，已拒绝执行：没有前台窗口');
});

test('an unavailable alert falls back to the visual notice and a throwing audit sink never breaks authorization', async () => {
  const auth = createL3Authorizer({
    now: () => 1000,
    playAlert: async () => { throw new Error('无声音设备'); },
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
  });
  const decision = await auth.request(REQUEST);
  assert.equal(decision.allowed, true);
  assert.equal(decision.soundPlayed, false);
  assert.equal(decision.visualFallback, true);

  const exploding: AuditSink = { record: () => { throw new Error('磁盘满了'); }, screenshots: () => false };
  const safe = createL3Authorizer({ audit: exploding, now: () => 1000, playAlert: played, requestApproval: async () => ({ decision: 'allow', scope: 'once' }) });
  const ok = await safe.request(REQUEST);
  assert.equal(ok.allowed, true);
});

test('createExplicitConfirmAuthorizer grants once and session scopes without a prompt', async () => {
  const auth = createExplicitConfirmAuthorizer();
  const once = await auth.request(REQUEST);
  assert.equal(once.allowed, true);
  assert.equal(once.code, 'L3_AUTH_ALLOWED');
  const session = await auth.request({ target: TARGET, action: 'type', scope: 'session' });
  assert.equal(session.allowed, true);
  assert.equal(auth.hasGrant({ target: TARGET, action: 'type' }), true);
  const ran = await auth.execute(REQUEST, async () => 'ran');
  assert.equal(ran.result, 'ran');
});
test('the snapshot is taken after approval and before the action, so the window the user switches to while waiting is restored', async () => {
  const order: string[] = [];
  let front = 42;
  let captured: unknown;
  const auth = createL3Authorizer({
    now: () => 1000,
    playAlert: async () => { order.push('alert'); return { played: true }; },
    requestApproval: async () => {
      order.push('approve-start');
      front = 99; // the user switches windows while the prompt waits
      order.push('approve-end');
      return { decision: 'allow', scope: 'once' };
    },
    captureState: async () => { order.push('capture'); return { foreground: front }; },
    restoreState: async state => { order.push('restore'); captured = state; return { foreground: true }; },
  });
  const out = await auth.execute({ ...REQUEST }, async () => { order.push('run'); return 'ok'; });
  assert.deepEqual(order, ['alert', 'approve-start', 'approve-end', 'capture', 'run', 'restore']);
  assert.deepEqual(captured, { foreground: 99 }, 'the snapshot must show the window the user switched to, not the one before the prompt');
  assert.deepEqual(out.restore, { ok: true, detail: '前台窗口已恢复' });
});

test('count is the total number of executions including the first: count 1 does not grant a second run', async () => {
  let asked = 0;
  const auth = createL3Authorizer({ now: () => 1000, playAlert: played, requestApproval: async () => { asked++; return { decision: 'allow', scope: 'session' }; } });
  const first = await auth.request({ ...REQUEST, scope: 'session', count: 1 });
  assert.equal(first.allowed, true);
  assert.equal(first.decidedBy, 'user');
  assert.equal(asked, 1);
  assert.equal(auth.hasGrant({ target: TARGET, action: 'click' }), false, 'the only allowed execution was the approved one');
  const second = await auth.request({ ...REQUEST, scope: 'session', count: 1 });
  assert.equal(second.decidedBy, 'user', 'count 1 is used up after the first execution, so a new prompt is needed');
  assert.equal(asked, 2);
});

test('count 3 allows the approved run plus two reuses, then deletes the grant', async () => {
  let asked = 0;
  const auth = createL3Authorizer({ now: () => 1000, playAlert: played, requestApproval: async () => { asked++; return { decision: 'allow', scope: 'session' }; } });
  const req: L3Request = { ...REQUEST, scope: 'session', count: 3 };
  const first = await auth.request(req);
  assert.equal(first.decidedBy, 'user');
  assert.equal(auth.hasGrant({ target: TARGET, action: 'click' }), true);
  const second = await auth.request(req);
  assert.equal(second.decidedBy, 'session-grant');
  const third = await auth.request(req);
  assert.equal(third.decidedBy, 'session-grant');
  assert.equal(auth.hasGrant({ target: TARGET, action: 'click' }), false, 'grant is deleted once the count is used up');
  const fourth = await auth.request(req);
  assert.equal(fourth.decidedBy, 'user');
  assert.equal(asked, 2);
});

test('a foreground-mode grant shares its count with the wildcard action grant', async () => {
  let asked = 0;
  const auth = createL3Authorizer({ now: () => 1000, playAlert: played, requestApproval: async () => { asked++; return { decision: 'allow', scope: 'session' }; } });
  const first = await auth.request({ target: TARGET, action: 'foreground-mode', scope: 'session', count: 2 });
  assert.equal(first.decidedBy, 'user');
  const click = await auth.request({ target: TARGET, action: 'click', scope: 'session' });
  assert.equal(click.decidedBy, 'session-grant');
  assert.equal(auth.hasGrant({ target: TARGET, action: 'click' }), false, 'both keys are dropped when the shared quota runs out');
  assert.equal(auth.hasGrant({ target: TARGET, action: 'foreground-mode' }), false);
  const again = await auth.request({ target: TARGET, action: 'click', scope: 'session' });
  assert.equal(again.decidedBy, 'user');
  assert.equal(asked, 2);
});

test('durationMs ends a session grant when it expires', async () => {
  let t = 5_000;
  let asked = 0;
  const auth = createL3Authorizer({ now: () => t, sessionTtlMs: 60_000, playAlert: played, requestApproval: async () => { asked++; return { decision: 'allow', scope: 'session' }; } });
  const first = await auth.request({ target: TARGET, action: 'click', scope: 'session', durationMs: 500 });
  assert.equal(first.decidedBy, 'user');
  t = 5_499;
  assert.equal(auth.hasGrant({ target: TARGET, action: 'click' }), true);
  t = 5_500;
  assert.equal(auth.hasGrant({ target: TARGET, action: 'click' }), false, 'durationMs expires the grant');
  const after = await auth.request({ target: TARGET, action: 'click', scope: 'session', durationMs: 500 });
  assert.equal(after.decidedBy, 'user');
  assert.equal(asked, 2);
});

test('a single-window grant never widens to the whole screen', async () => {
  let asked = 0;
  const auth = createL3Authorizer({ now: () => 1000, playAlert: played, requestApproval: async () => { asked++; return { decision: 'allow', scope: 'session' }; } });
  const windowGrant = await auth.request({ target: TARGET, action: 'click', scope: 'session' });
  assert.equal(windowGrant.decidedBy, 'user');
  assert.equal(auth.hasGrant({ target: { screen: true }, action: 'click' }), false);
  const screenRequest = await auth.request({ target: { screen: true }, action: 'click', scope: 'session' });
  assert.equal(screenRequest.decidedBy, 'user', 'a window grant does not authorize the whole screen');
  assert.equal(asked, 2);
  assert.equal(auth.hasGrant({ target: { screen: true }, action: 'click' }), true);
  const windowAgain = await auth.request({ target: TARGET, action: 'click', scope: 'session' });
  assert.equal(windowAgain.decidedBy, 'session-grant');
});

test('only a whole secure-desktop title is refused; an ordinary title containing 登录 is allowed', async () => {
  let asked = 0;
  const auth = createL3Authorizer({ now: () => 1000, playAlert: played, requestApproval: async () => { asked++; return { decision: 'allow', scope: 'once' }; } });
  const normal = await auth.request({ target: { exe: 'notepad.exe', title: '请登录后继续 - 记事本' }, action: 'type', scope: 'once' });
  assert.equal(normal.allowed, true);
  assert.equal(normal.code, 'L3_AUTH_ALLOWED');
  for (const title of ['登录', '安全桌面', '锁屏', 'Windows 安全中心', 'Windows Security', '用户账户控制', 'User Account Control', ' 登录 ', 'Windows 默认锁屏界面']) {
    const denied = await auth.request({ target: { exe: 'notepad.exe', title }, action: 'type', scope: 'once' });
    assert.equal(denied.allowed, false, title + ' must be refused');
    assert.equal(denied.code, 'L3_SECURE_DESKTOP');
    assert.equal(denied.message, '锁屏、安全桌面、UAC 弹窗或登录界面不允许前台输入。');
  }
  assert.equal(asked, 1, 'no prompt was raised for any secure title');
});

test('the authorization dialog sizes itself from measured text (no fixed size or clipped buttons)', () => {
  const script = readFileSync(new URL('../scripts/l3-authorize.ps1', import.meta.url), 'utf8');
  assert.match(script, /function Measure-DialogText/, 'a measurement helper decides the layout');
  assert.match(script, /TextRenderer\]::MeasureText\(\$text, \$font/, 'text is measured with the real font');
  assert.match(script, /\$label\.Size = Measure-DialogText \$text \$font \$maxTextWidth/, 'labels wrap at the measured width');
  assert.match(script, /\$button\.Size = New-Object System\.Drawing\.Size\(\$width, \$height\)/, 'buttons grow with their text');
  assert.match(script, /\$buttonTop = \$y/, 'button row follows the measured stack');
  assert.match(script, /\$form\.ClientSize = New-Object System\.Drawing\.Size\(\(\$contentWidth \+ 2 \* \$pad\), \(\$buttonTop \+ \$deny\.Height \+ \$pad\)\)/, 'the client area is derived from content, not a constant');
  assert.doesNotMatch(script, /\$form\.(?:Width|Height) = \d+/, 'no fixed window size');
  assert.doesNotMatch(script, /\.(?:Top|Left|Width|Height) = \d+/, 'no fixed control coordinates');
});
