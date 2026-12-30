// tests/desktopUiaInput.test.ts
// UI Automation as the agent meets it: the same desktop tool, one more action, and no real input anywhere.
// Everything here is a fake driver, so the shape of every message and every argument is pinned without Windows.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop, type Desktop } from '../src/desktop/desktop.ts';
import { INPUTS } from '../src/desktop/turns.ts';
import { computerTools, type ToolsDeps } from '../src/tools.ts';

type Args = Record<string, unknown>;
/**
 * A test may hand the tool a shape the schema forbids, because the model can type anything into a string field.
 * The cast is what lets a number or a null reach the runtime at all; the assertions are unchanged.
 */
const wrong = (input: Args) => input as unknown as Parameters<Desktop['act']>[0];
const WECHAT = { hwnd: 67996, pid: 14568, exe: 'Weixin', title: '微信', minimized: false, width: 1750, height: 1400 };
const TERMINAL = { hwnd: 500, pid: 9, exe: 'WindowsTerminal', title: 'Windows PowerShell', minimized: false, width: 2000, height: 1100 };
const EDGE = { hwnd: 31337, pid: 991, exe: 'msedge', title: 'Edge', minimized: false, width: 1600, height: 1000 };

/** What the helper answers for uia list on the 微信 window: three controls, every field filled differently. */
const LISTED = {
  uia: {
    hwnd: WECHAT.hwnd, name: '微信', count: 3, truncated: false,
    elements: [
      { ref: '2', role: 'Button', name: '发送', automationId: 'btnSend', className: 'Button', enabled: true, offscreen: false, patterns: ['Invoke'], x: 10, y: 20, width: 100, height: 30 },
      { ref: '2/0', role: 'Edit', name: '输入', automationId: '', className: 'Edit', enabled: true, offscreen: false, patterns: ['Value', 'ScrollItem'], x: 0, y: 0, width: 0, height: 0 },
      { ref: '3', role: 'ListItem', name: '项目一', automationId: '', className: 'ListBox', enabled: false, offscreen: true, patterns: [], x: 1, y: 2, width: 3, height: 4 },
    ],
  },
};

/** The Windows helper as it answers on a working desktop: pictures come back as a real file. */
function fake(windows: (typeof WECHAT)[], overrides: Record<string, (args: Args) => unknown> = {}) {
  const calls: [string, Args][] = [];
  let picture = 0;
  const answers: Record<string, (args: Args) => unknown> = {
    windows: () => ({ windows, foreground: TERMINAL.hwnd }),
    shot: args => { writeFileSync(String(args.file), `png${++picture}`); return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1280 }; },
    cursor: () => ({ cursor: [10, 20] }),
    class: () => ({ className: 'Notepad' }),
    uia: () => LISTED,
    ...overrides,
  };
  const driver = {
    call: async (op: string, args: Args = {}): Promise<Record<string, unknown>> => {
      calls.push([op, args]);
      return (answers[op] ?? (() => ({})))(args) as Record<string, unknown>;
    },
  };
  return { calls, driver, ops: () => calls.map(([op]) => op) };
}
function setup(windows: (typeof WECHAT)[] = [TERMINAL, WECHAT], overrides: Record<string, (args: Args) => unknown> = {}) {
  const f = fake(windows, overrides);
  return { ...f, desktop: createDesktop({ driver: f.driver, running: async () => false, settleMs: 0, appearMs: 50 }) };
}
const opened = async (s: ReturnType<typeof setup>, app = '微信') => { await s.desktop.act({ action: 'open', app }); return s; };

test('uia will not run before a window is open', async () => {
  const s = setup();
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'list' }), /还没有打开窗口：先 desktop open 一个程序/);
  assert.deepEqual(s.ops(), [], 'nothing is asked of the helper when there is no window to walk');
});

test('uia refuses to guess which operation to run', async () => {
  const s = await opened(setup());
  await assert.rejects(s.desktop.act({ action: 'uia' }), /uia 要给 op：list、invoke、setValue、select、toggle、expand、collapse、scrollIntoView/);
  await assert.rejects(s.desktop.act({ action: 'uia', op: '  ' }), /uia 要给 op：list、invoke/);
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'frobnicate' }), /不认识的 uia op：frobnicate；可用：list、invoke、setValue、select、toggle、expand、collapse、scrollIntoView/);
  assert.ok(!s.ops().includes('uia'), 'an unknown op never reaches the helper');
});

test('uia list shows one line per control, in the order the helper walked them', async () => {
  const s = await opened(setup());
  const listed = await s.desktop.act({ action: 'uia', op: 'list' });
  assert.deepEqual(s.calls.find(([op]) => op === 'uia')![1], { hwnd: WECHAT.hwnd, op: 'list' });
  assert.equal(listed.text, [
    '窗口「微信」的界面元素 3 个（全部）',
    '2 Button "发送" id=btnSend [Invoke] @10,20 100x30',
    '2/0 Edit "输入" id= [Value ScrollItem] @0,0 0x0',
    '3 ListItem "项目一" id= [] @1,2 3x4',
  ].join('\n'));
  assert.equal(listed.image, undefined, 'listing controls takes no picture of its own');
});

test('uia list falls back to the window the agent opened when the helper names none', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], { uia: () => ({ uia: { hwnd: WECHAT.hwnd, count: 1, elements: [{ ref: '0', role: 'Button', name: '发送', patterns: ['Invoke'], x: 0, y: 0, width: 10, height: 10 }] } }) }));
  const listed = await s.desktop.act({ action: 'uia', op: 'list' });
  assert.match(listed.text, /^窗口「微信」的界面元素 1 个（全部）\n0 Button "发送" id= \[Invoke\] @0,0 10x10$/);
});

test('uia list says so when the window has nothing to list', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], { uia: () => ({ uia: { hwnd: WECHAT.hwnd, name: '微信', count: 0, truncated: false, elements: [] } }) }));
  const listed = await s.desktop.act({ action: 'uia', op: 'list' });
  assert.equal(listed.text, '这个窗口没有可列出的界面元素；可以试 desktop shot 或换用坐标点击。');
});

test('uia list passes max through and says how much it left out', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: () => ({ uia: { hwnd: WECHAT.hwnd, name: '微信', count: 3, truncated: true, elements: LISTED.uia.elements.slice(0, 3) } }),
  }));
  const listed = await s.desktop.act({ action: 'uia', op: 'list', max: 2.7 });
  assert.deepEqual(s.calls.find(([op]) => op === 'uia')![1], { hwnd: WECHAT.hwnd, op: 'list', max: 2 }, 'a limit is a whole number of rows');
  assert.equal(listed.text.split('\n')[0], '窗口「微信」的界面元素 3 个（只列了前 3 个）');
  assert.equal(listed.text.split('\n').length, 4);
});

test('a uia operation needs a control ref', async () => {
  const s = await opened(setup());
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'invoke' }), /uia 操作要给 ref：先用 desktop action=uia op=list 看界面元素的编号/);
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'invoke', ref: '   ' }), /uia 操作要给 ref/);
  await assert.rejects(s.desktop.act(wrong({ action: 'uia', op: 'toggle', ref: 12 })), /uia 操作要给 ref/, 'a ref is a string like 3/0/2, never a number');
  assert.ok(!s.ops().includes('uia'), 'no ref means no call');
});

test('uia setValue needs a string value, and an empty string is a value', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: args => ({ uia: { op: String(args.op), ref: String(args.ref), name: '输入', role: 'Edit', patterns: ['Value'], gone: false } }),
  }));
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'setValue', ref: '2/0' }), /uia setValue 要给 value（字符串，可以是空的）/);
  await assert.rejects(s.desktop.act(wrong({ action: 'uia', op: 'setValue', ref: '2/0', value: 42 })), /uia setValue 要给 value/);
  await assert.rejects(s.desktop.act(wrong({ action: 'uia', op: 'setValue', ref: '2/0', value: null })), /uia setValue 要给 value/);
  assert.ok(!s.ops().includes('uia'));
  const cleared = await s.desktop.act({ action: 'uia', op: 'setValue', ref: '2/0', value: '' });
  assert.deepEqual(s.calls.find(([op]) => op === 'uia')![1], { hwnd: WECHAT.hwnd, op: 'setValue', ref: '2/0', value: '' }, 'clearing a field is a real command');
  assert.match(cleared.text, /^已对「输入」（Edit）执行 setValue。/);
});

test('a uia operation names the control it acted on and the arguments it sent', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: args => ({ uia: { op: String(args.op), ref: String(args.ref), name: '发送', role: 'Button', patterns: ['Invoke'], gone: false } }),
  }));
  const done = await s.desktop.act({ action: 'uia', op: 'invoke', ref: '2' });
  assert.deepEqual(s.calls.find(([op]) => op === 'uia')![1], { hwnd: WECHAT.hwnd, op: 'invoke', ref: '2' });
  assert.match(done.text, /^已对「发送」（Button）执行 invoke。/);
  assert.doesNotMatch(done.text, /消失了/);
});

test('a uia operation says when the control it just acted on is gone, and still succeeds', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: () => ({ uia: { op: 'invoke', ref: '3/1', name: '关闭', role: 'Button', patterns: ['Invoke'], gone: true } }),
  }));
  const done = await s.desktop.act({ action: 'uia', op: 'invoke', ref: '3/1' });
  assert.match(done.text, /^已对「关闭」（Button）执行 invoke。（操作后这个控件消失了）/);
  assert.equal(done.image, undefined, 'text says the control is gone; no picture by default');
});

test('a uia operation is text-only by default and answers with a picture only when asked', async () => {
  const s = await opened(setup());
  const before = s.ops().filter(op => op === 'shot').length;
  const textOnly = await s.desktop.act({ action: 'uia', op: 'toggle', ref: '4' });
  assert.equal(s.ops().filter(op => op === 'shot').length, before, 'no picture unless asked');
  assert.equal(textOnly.image, undefined);
  const withPicture = await s.desktop.act({ action: 'uia', op: 'toggle', ref: '4', shot: true });
  assert.equal(s.ops().filter(op => op === 'shot').length, before + 1, 'shot:true takes exactly one fresh picture');
  assert.match(withPicture.text, /的截图附在结果里（1280×1024）/);
  assert.match(String(withPicture.image!.data), /^png\d+$/);
});

test('uia reaches a Chromium window that posted input cannot reach', async () => {
  const s = await opened(setup([TERMINAL, EDGE], { class: () => ({ className: 'Chrome_WidgetWin_1' }) }), 'Edge');
  const listed = await s.desktop.act({ action: 'uia', op: 'list' });
  assert.match(listed.text, /^窗口「微信」的界面元素 3 个（全部）/);
  assert.ok(!s.ops().includes('class'), 'uia never asks what kind of program it is talking to: the refusal is for posted input only');
  await assert.rejects(s.desktop.act({ action: 'click', x: 10, y: 10 }), /这个程序（Chromium\/Electron\/Edge）是浏览器内核.*page_open/);
  assert.ok(s.ops().includes('class'), 'posted input is still refused for a Chromium window');
});

test('a helper failure is reported as 没做成 with the helper\'s own reason', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: () => { throw new Error('找不到编号为 999/0/0 的控件，界面可能变了，请重新 uia list'); },
  }));
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'invoke', ref: '999/0/0' }), /^Error: 没做成：找不到编号为 999\/0\/0 的控件，界面可能变了，请重新 uia list$/);
});

test('the desktop tool tells the model that uia exists, with its arguments', async () => {
  const tools = computerTools({
    desktop: { act: async () => ({ text: '' }) },
    // procedure_save's description reads deps.library.dir, so the tool list cannot be built without it.
    library: { dir: 'D:/stub/operations' },
  } as unknown as ToolsDeps);
  const spec = tools.find(tool => tool.name === 'desktop');
  assert.ok(spec, 'the desktop tool is offered whenever desktop control is on');
  assert.match(spec!.description, /uia（UI Automation/);
  assert.match(spec!.description, /op=list 先列出窗口里的控件和编号 ref/);
  for (const key of ['op', 'ref', 'value', 'max']) assert.ok(spec!.inputSchema.properties[key], `the model can pass ${key}`);
  assert.deepEqual(spec!.inputSchema.required, ['action']);
  assert.equal(INPUTS.uia, '界面调用', 'the turn recorder knows the name of this action');
});

test('a uia operation that closes the window is a success, without a picture to show', async () => {
  let alive = true;
  const s = await opened(setup([TERMINAL, WECHAT], {
    windows: () => ({ windows: alive ? [TERMINAL, WECHAT] : [TERMINAL], foreground: TERMINAL.hwnd }),
    uia: () => { alive = false; return { uia: { op: 'invoke', ref: '5', name: '关闭', role: 'Button', patterns: ['Invoke'], gone: false } }; },
  }));
  // Binding a window takes a picture of it, so the count to compare against is whatever open already left.
  const before = s.ops().filter(op => op === 'shot').length;
  const closed = await s.desktop.act({ action: 'uia', op: 'invoke', ref: '5' });
  assert.equal(closed.text, '已对「关闭」（Button）执行 invoke。（操作后这个窗口关掉了，窗口绑定已解除。）');
  assert.equal(closed.image, undefined, 'a window that is gone cannot be pictured, and the success says so instead');
  assert.equal(s.ops().filter(op => op === 'shot').length, before, 'the uia operation added no picture of a window that closed itself');
  await assert.rejects(s.desktop.act({ action: 'shot' }), /还没有打开窗口：先 desktop open 一个程序/, 'the binding is released, so the next step has to open a window again');
});

test('a window that closes during a click is still reported as a failed click', async () => {
  let alive = true;
  const s = await opened(setup([TERMINAL, WECHAT], {
    windows: () => ({ windows: alive ? [TERMINAL, WECHAT] : [TERMINAL], foreground: TERMINAL.hwnd }),
  }));
  alive = false;
  await assert.rejects(s.desktop.act({ action: 'click', x: 10, y: 10 }), (error: Error) => {
    assert.equal(error.message, '微信 的窗口不见了（关掉了、最小化了或收进了托盘）：先 desktop open 它', 'only uia treats a vanished window as finished');
    return true;
  });
  assert.equal(s.ops().filter(op => op === 'click').length, 1, 'the input was posted; what failed is knowing how it landed');
});

test('uia setValue is text-only by default; shot:true asks for a picture', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: () => ({ uia: { op: 'setValue', ref: '2/0', name: '输入', role: 'Edit', patterns: ['Value'], gone: false } }),
  }));
  const before = s.ops().filter(op => op === 'shot').length;
  const textOnly = await s.desktop.act({ action: 'uia', op: 'setValue', ref: '2/0', value: '新文本' });
  assert.equal(s.ops().filter(op => op === 'shot').length, before, 'text is enough: no picture by default');
  assert.equal(textOnly.image, undefined);
  assert.equal(textOnly.text, '已对「输入」（Edit）执行 setValue。');
  const withPicture = await s.desktop.act({ action: 'uia', op: 'setValue', ref: '2/0', value: '再看一眼', shot: true });
  assert.equal(s.ops().filter(op => op === 'shot').length, before + 1, 'shot:true takes one fresh picture');
  assert.ok(withPicture.image);
});

test('uia list keeps no window-gone tolerance of its own', async () => {
  let alive = true;
  const s = await opened(setup([TERMINAL, WECHAT], {
    windows: () => ({ windows: alive ? [TERMINAL, WECHAT] : [TERMINAL], foreground: TERMINAL.hwnd }),
    uia: () => { if (!alive) throw new Error('窗口已经不在了：先 desktop open 它'); return LISTED; },
  }));
  const before = s.ops().filter(op => op === 'shot').length;
  const listed = await s.desktop.act({ action: 'uia', op: 'list' });
  assert.equal(listed.text.split('\n')[0], '窗口「微信」的界面元素 3 个（全部）', 'the listing keeps its exact shape');
  assert.equal(listed.image, undefined, 'listing takes no picture');
  alive = false;
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'list' }), /^Error: 没做成：窗口已经不在了：先 desktop open 它$/, "the helper's refusal is surfaced, never turned into a success");
  assert.equal(s.ops().filter(op => op === 'shot').length, before, 'neither listing attempt took a picture');
});

// --- getText: reading a control's current text/value back ---

test('uia getText returns the value the helper read, with its length', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: () => ({ uia: { op: 'getText', ref: '2/0', name: '输入', role: 'Edit', text: '你好世界', how: 'value', has: true } }),
  }));
  const read = await s.desktop.act({ action: 'uia', op: 'getText', ref: '2/0' });
  assert.deepEqual(s.calls.find(([op]) => op === 'uia')![1], { hwnd: WECHAT.hwnd, op: 'getText', ref: '2/0' });
  assert.equal(read.text, '「输入」现在的值（4 个字符）：\n你好世界');
  assert.equal(read.image, undefined, 'reading text takes no picture');
});

test('uia getText says plainly when a control has no readable text', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: () => ({ uia: { op: 'getText', ref: '3', name: '项目一', role: 'ListItem', text: null, how: null, has: false } }),
  }));
  const read = await s.desktop.act({ action: 'uia', op: 'getText', ref: '3' });
  assert.equal(read.text, '「项目一」没有可读取的文字（既没有值也没有文本）；可以 desktop shot 看一眼。');
});

test('uia getText falls back to the ref when the helper names no control', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: () => ({ uia: { op: 'getText', ref: '5/1', text: 'x', how: 'text', has: true } }),
  }));
  const read = await s.desktop.act({ action: 'uia', op: 'getText', ref: '5/1' });
  assert.equal(read.text, '「5/1」现在的文本（1 个字符）：\nx');
});

// --- wait: waiting for a control to appear or disappear ---

test('uia wait reports a control that appeared', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: () => ({ uia: { op: 'wait', ref: '2/0', want: 'present', reached: true, waited: 5000 } }),
  }));
  const waited = await s.desktop.act({ action: 'uia', op: 'wait', ref: '2/0' });
  assert.deepEqual(s.calls.find(([op]) => op === 'uia')![1], { hwnd: WECHAT.hwnd, op: 'wait', ref: '2/0', max: 5000 }, 'the default wait is 5 seconds');
  assert.equal(waited.text, '「2/0」已经出现了。');
});

test('uia wait for gone, and a timeout says what is still there', async () => {
  const appeared = await opened(setup([TERMINAL, WECHAT], {
    uia: () => ({ uia: { op: 'wait', ref: '2/0', want: 'gone', reached: true, waited: 3000 } }),
  }));
  assert.equal((await appeared.desktop.act({ action: 'uia', op: 'wait', ref: '2/0', value: 'gone', max: 3 })).text, '「2/0」已经消失了。');
  const timedOut = await opened(setup([TERMINAL, WECHAT], {
    uia: () => ({ uia: { op: 'wait', ref: '9/9', want: 'present', reached: false, waited: 4000 } }),
  }));
  assert.equal((await timedOut.desktop.act({ action: 'uia', op: 'wait', ref: '9/9', max: 4 })).text, '等了 4 秒，「9/9」还没出现；可以 desktop shot 看一眼再决定。');
});

test('uia wait clamps the timeout to 1..10 seconds', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], { uia: () => ({ uia: { op: 'wait', ref: '2', want: 'present', reached: true, waited: 1000 } }) }));
  await s.desktop.act({ action: 'uia', op: 'wait', ref: '2', max: 99 });
  assert.deepEqual(s.calls.filter(([op]) => op === 'uia').pop()![1], { hwnd: WECHAT.hwnd, op: 'wait', ref: '2', max: 10000 }, '99 seconds is capped at 10');
  await s.desktop.act({ action: 'uia', op: 'wait', ref: '2', max: 0 });
  assert.equal(s.calls.filter(([op]) => op === 'uia').pop()![1].max, 1000, '0 is lifted to the 1-second floor');
});

test('getText and wait still need a ref', async () => {
  const s = await opened(setup());
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'getText' }), /uia 操作要给 ref/);
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'wait' }), /uia 操作要给 ref/);
});
test('a foreground change reported by the helper is a failure, never a warning', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: args => ({ uia: { op: String(args.op), ref: String(args.ref), name: '项目一', role: 'ListItem', patterns: ['SelectionItem'], gone: false, focusStolen: true } }),
  }));
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'select', ref: '3' }), (error: unknown) => {
    assert.equal((error as Error).message, 'uia 操作改变了前台窗口，可能抢了用户焦点；后台模式不允许，已按失败处理。这一步可能已部分生效，先 desktop shot 确认；改用前台模式（先征得用户同意）或后台 click/type。');
    return true;
  });
});

test('a helper refusal to run an unsafe uia op is surfaced as 没做成 without being retried', async () => {
  const s = await opened(setup([TERMINAL, WECHAT], {
    uia: () => { throw new Error('控件「项目一」的 expand 没有后台安全的替代方式（ExpandCollapsePattern.Expand 可能把窗口顶到前台），后台模式拒绝执行；改用前台模式（先征得用户同意并过 L3 授权），或改用 desktop 的 click / press 等后台动作。'); },
  }));
  const before = s.ops().filter(op => op === 'uia').length;
  await assert.rejects(s.desktop.act({ action: 'uia', op: 'expand', ref: '5' }), (error: unknown) => {
    assert.equal((error as Error).message, '没做成：控件「项目一」的 expand 没有后台安全的替代方式（ExpandCollapsePattern.Expand 可能把窗口顶到前台），后台模式拒绝执行；改用前台模式（先征得用户同意并过 L3 授权），或改用 desktop 的 click / press 等后台动作。');
    return true;
  });
  assert.equal(s.ops().filter(op => op === 'uia').length, before + 1, 'the refusal is not retried and nothing else is sent');
});
