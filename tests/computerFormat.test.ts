// tests/computerFormat.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProcedure, procedurePath, ProcedureError, substitute } from '../src/procedures/format.ts';

const unread = {
  name: 'bili_unread', description: '看谁找我', params: {}, onAlarm: true, summary: '私信 {{dm}}；回复我 {{count}}',
  steps: [
    { open: 'https://message.bilibili.com/' },
    { wait: { text: '我的消息', seconds: 8 } },
    { click: { role: 'link', name: '回复我的' } },
    { check: { text: '回复我的' } },
    { extract: { list: { css: '.reply-item' }, fields: { uid: { css: 'a.name', attr: 'data-uid' }, who: { css: 'a.name' }, text: { css: '.text' }, id: { css: '.item', attr: 'data-id' } } } },
    { script: 'return document.querySelectorAll(".unread").length', as: 'dm' },
  ],
  messages: { channel: 'bilibili', accountId: 'me', conversationType: 'group', conversationId: '{{id}}', messageId: '{{id}}', speakerId: '{{uid}}', speakerName: '{{who}}', content: '{{text}}' },
};

test('a whole tool parses and keeps what it declared', () => {
  const procedure = parseProcedure(unread);
  assert.equal(procedure.name, 'bili_unread');
  assert.equal(procedure.steps.length, 6);
  assert.equal(procedure.onAlarm, true);
  assert.equal(procedure.messages?.channel, 'bilibili');
});

test('mistakes are refused with where they are', () => {
  const bad = (patch: object, pattern: RegExp) => assert.throws(() => parseProcedure({ ...unread, ...patch }), (error: Error) => error instanceof ProcedureError && pattern.test(error.message));
  bad({ name: 'bili/unread' }, /^name：/);
  bad({ steps: [] }, /^steps：/);
  bad({ steps: [{ click: {} }] }, /^steps\[0\]\.click：/);
  bad({ steps: [{ click: { role: 'link' }, open: 'x' }] }, /^steps\[0\]：/);
  bad({ steps: [{ type: { into: { name: '输入' }, text: '{{who}}' } }] }, /steps\[0\]\.type\.text：.*who/);
  bad({ params: { who: { type: 'string', required: true } } }, /^onAlarm：/);
  bad({ steps: [{ script: 'x'.repeat(4001) }] }, /^steps\[0\]\.script：/);
  bad({ messages: { ...unread.messages, content: '{{body}}' } }, /^messages\.content：.*body/);
  bad({ messages: { ...unread.messages, channel: 'B站' } }, /^messages\.channel：/);
  bad({ summary: '{{nothing}}' }, /^summary：.*nothing/);
});

test('templates take parameters and row fields, unknown ones become empty', () => {
  assert.equal(substitute('给 {{who}} 发 {{n}}', { who: '阿明', n: 2 }), '给 阿明 发 2');
  assert.equal(substitute('{{missing}}!', {}), '!');
});

test('unknown keys are refused wherever they appear, so a typo cannot widen an anchor', () => {
  const bad = (patch: object, pattern: RegExp) => assert.throws(() => parseProcedure({ ...unread, ...patch }), (error: Error) => error instanceof ProcedureError && pattern.test(error.message));
  bad({ steps: [{ click: { role: 'link', nmae: '回复我的' } }] }, /^steps\[0\]\.click：.*nmae/);
  bad({ stpes: [] }, /^工具：.*stpes/);
  bad({ messages: { ...unread.messages, contnet: 'x' } }, /^messages：.*contnet/);
  bad({ steps: [{ wait: { text: 'a', secnods: 3 } }] }, /^steps\[0\]\.wait：.*secnods/);
  bad({ steps: [{ type: { into: { name: 'a' }, txt: 'b' } }] }, /^steps\[0\]\.type：.*txt/);
  bad({ params: { a: { type: 'string', requried: true } } }, /^params\.a：.*requried/);
});

test('page wait accepts a plain seconds sleep as well as a condition', () => {
  const base = { name: 'sleep_test', description: '等一会', params: {} };
  const procedure = parseProcedure({ ...base, steps: [{ wait: { seconds: 2 } }, { wait: { text: '好了', seconds: 5 } }] });
  assert.deepEqual(procedure.steps, [{ wait: { seconds: 2 } }, { wait: { text: '好了', seconds: 5 } }]);
  const bad = (patch: object, pattern: RegExp) => assert.throws(() => parseProcedure({ ...base, ...patch }), (error: Error) => error instanceof ProcedureError && pattern.test(error.message));
  bad({ steps: [{ wait: {} }] }, /至少要有 text、url、anchor 或 seconds/);
});

test('names that would reach the prototype are refused', () => {
  const bad = (patch: object) => assert.throws(() => parseProcedure({ ...unread, ...patch }), ProcedureError);
  bad({ params: JSON.parse('{"__proto__":{"type":"string"}}') });
  bad({ steps: [{ script: 'return 1', as: 'constructor' }] });
});

test('press must be a key she can send; a script result name cannot collide', () => {
  const bad = (patch: object, pattern: RegExp) => assert.throws(() => parseProcedure({ ...unread, ...patch }), (error: Error) => error instanceof ProcedureError && pattern.test(error.message));
  bad({ steps: [{ press: 'Enterr' }] }, /^steps\[0\]\.press：/);
  bad({ steps: [{ script: 'return 1', as: 'count' }] }, /^steps\[0\]\.as：/);
  bad({ params: { n: { type: 'string' } }, steps: [{ script: 'return 1', as: 'n' }] }, /^steps\[0\]\.as：/);
  bad({ steps: [{ script: 'return 1', as: 'a' }, { script: 'return 2', as: 'a' }] }, /^steps\[1\]\.as：/);
  assert.doesNotThrow(() => parseProcedure({ ...unread, steps: [{ press: 'Enter' }] , messages: undefined, summary: undefined }));
});

test('a field with only attr reads the list item itself; without attr it needs an anchor', () => {
  const extractOf = (field: object) => ({ ...unread, messages: undefined, summary: undefined, steps: [{ extract: { list: { css: '.item' }, fields: { id: field } } }] });
  assert.deepEqual((parseProcedure(extractOf({ attr: 'data-id' })).steps[0] as { extract: { fields: object } }).extract.fields, { id: { attr: 'data-id' } });
  assert.throws(() => parseProcedure(extractOf({})), ProcedureError);
});

test('substitute only reads own values and turns null into empty', () => {
  assert.equal(substitute('{{constructor}}|{{a}}', { a: null }), '|');
});

test('a tool that runs before the alarm cannot send anything out', () => {
  assert.throws(() => parseProcedure({ name: 'bili_ping', description: 'x', params: {}, onAlarm: true, steps: [{ click: { role: 'button' }, outward: true }] }),
    (error: Error) => error instanceof ProcedureError && /^onAlarm：例行自动跑的操作不能有向外发出的步骤$/.test(error.message));
});

test('an open step takes only web addresses, or a parameter that is checked when it runs', () => {
  const open = (address: string) => () => parseProcedure({ ...unread, messages: undefined, summary: undefined, onAlarm: undefined, params: { url: { type: 'string' } }, steps: [{ open: address }] });
  for (const bad of ['file:///C:/', 'chrome://settings', 'edge://flags', 'javascript:alert(1)', 'data:text/html,x', 'example.com']) assert.throws(open(bad), (error: Error) => error instanceof ProcedureError && /只能打开 http 或 https 地址/.test(error.message));
  for (const good of ['https://example.com/', 'http://example.com/', 'about:blank', '{{url}}']) assert.doesNotThrow(open(good));
});

test('category has a default; names may be Chinese but never a path or the guide', () => {
  const plain = parseProcedure({ name: '发送消息', description: '发', params: {}, steps: [{ open: 'https://example.com/' }] });
  assert.equal(plain.category, '未分类');
  assert.equal(procedurePath(plain), '未分类/发送消息');
  assert.equal(parseProcedure({ name: 'x1', category: 'wechat', description: 'd', params: {}, steps: [{ open: 'https://e.com/' }] }).category, 'wechat');
  assert.equal(parseProcedure({ name: 'x1', description: 'd', params: {}, steps: [{ open: 'https://e.com/' }] }, 'bilibili').category, 'bilibili', 'a file without category takes its folder');
  for (const name of ['a/b', 'a.b', '目录', '', 'x'.repeat(41), 'a:b']) assert.throws(() => parseProcedure({ name, description: 'd', params: {}, steps: [{ open: 'https://e.com/' }] }), /^ProcedureError: name：/, name);
  assert.throws(() => parseProcedure({ name: 'x1', category: '../up', description: 'd', params: {}, steps: [{ open: 'https://e.com/' }] }), /category：/);
});

test('saveAs declares vars.* for later steps and summary, with prototype and ordering guards', () => {
  const proc = parseProcedure({
    name: 'copy_title', description: '抓标题再填', params: { q: { type: 'string', required: true } },
    summary: '已填 {{vars.title}}',
    steps: [
      { open: 'https://example.com/?q={{q}}' },
      { script: 'return document.title', saveAs: 'title' },
      { type: { into: { role: 'textbox' }, text: '{{vars.title}}' } },
      { extract: { list: { css: '.item' }, fields: { name: { css: '.n' } } }, saveAs: 'items' },
      { check: { text: '{{vars.items}}' } },
    ],
  });
  assert.equal(proc.steps.length, 5);
  assert.equal(substitute('{{vars.a}}|{{vars.obj}}|{{vars.__proto__}}|{{vars.missing}}', { vars: { a: 'hi', obj: { k: 1 } } }), 'hi|{"k":1}||');
  assert.throws(() => parseProcedure({
    name: 'use_before_save', description: 'd', params: {},
    steps: [
      { type: { into: { role: 'textbox' }, text: '{{vars.title}}' } },
      { script: 'return "t"', saveAs: 'title' },
    ],
  }), /\{\{vars\.title\}\} 不是已声明的变量（前面的步骤没有 saveAs: "title"）/);
  assert.throws(() => parseProcedure({
    name: 'dup_var', description: 'd', params: {},
    steps: [
      { script: 'return 1', saveAs: 'x' },
      { script: 'return 2', saveAs: 'x' },
    ],
  }), /steps\[1\]\.saveAs：x 已经被前面的步骤保存过了/);
  assert.throws(() => parseProcedure({
    name: 'proto_var', description: 'd', params: {},
    steps: [{ script: 'return 1', saveAs: 'constructor' }],
  }), /steps\[0\]\.saveAs：变量名 constructor/);
});

test('mixed procedures validate surface per step and reject forbidden fields', () => {
  const mixed = parseProcedure({
    name: 'web_to_note', category: 'demo', description: '网页抓标题写入桌面记事本', where: 'mixed',
    params: { url: { type: 'string', required: true } },
    summary: '已写入 {{vars.note}}',
    window: { exe: 'notepad.exe' },
    steps: [
      { surface: 'page', open: '{{url}}' },
      { surface: 'page', script: 'return document.title', saveAs: 'title' },
      { surface: 'desktop', uia: { op: 'setValue', ref: '1', value: '{{vars.title}}' }, outward: true },
      { surface: 'desktop', uia: { op: 'getText', ref: '1' }, saveAs: 'note' },
    ],
  });
  assert.equal(mixed.where, 'mixed');
  assert.equal(mixed.steps.length, 4);
  assert.throws(() => parseProcedure({
    name: 'bad_surface', description: 'd', where: 'mixed', params: {},
    steps: [{ open: 'https://example.com/' }],
  }), /steps\[0\]\.surface：mixed 流程的每一步都必须声明 surface（page、desktop、screen、session）/);
  assert.throws(() => parseProcedure({
    name: 'bad_alarm', description: 'd', where: 'mixed', onAlarm: true, params: {},
    steps: [{ surface: 'page', open: 'https://example.com/' }],
  }), /onAlarm：混合操作不能用/);
  assert.throws(() => parseProcedure({
    name: 'bad_uia', description: 'd', where: 'desktop', params: {},
    steps: [{ uia: { op: 'explode' } }],
  }), /steps\[0\]\.uia\.op：不认识 op explode/);
});
