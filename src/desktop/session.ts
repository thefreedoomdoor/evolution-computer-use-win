// src/desktop/session.ts
// The session-mode desktop adapter: every window lookup, launch, UIA call, screenshot and real input
// goes through the child-session helper pipe instead of the main desktop helper.
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditEntry, AuditSink } from '../audit.ts';
import { parseBatch, runBatch } from './batch.ts';
import { desktopKey, holdMs, IMAGE_EDGE, largest, NOTCHES, UIA_OPS, uiaListText, VK, windowsNamed, type DesktopInput, type DesktopResult, type Listed } from './desktop.ts';
import { inspectWindow } from './inspect.ts';
import { createRecording } from './recording.ts';
import { createTurns, STOPPED } from './turns.ts';
import { watching } from './watching.ts';

export type { DesktopResult };

/** The child-session helper pipe this adapter talks to (one request line, one reply line). */
export interface SessionHelper {
  call(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  stop?(): void | Promise<void>;
}

/** An audit record written by the session channel carries the channel marker and its session id. */
export interface SessionAuditEntry extends AuditEntry {
  mode: 'session';
  sessionId: number | string;
}

export interface SessionAuditSink {
  record(entry: SessionAuditEntry): void;
  screenshots(): boolean;
}

export interface SessionDesktopDeps {
  helper: SessionHelper;
  sessionId: number | string;
  audit?: SessionAuditSink;
  /** 子会话存续期间的常驻横幅：show=false 只收提示；app 是当前在操作的窗口名。 */
  sign?: (show: boolean, app?: string, task?: string) => Promise<void>;
  /** 可选帧回调（仅在预览开启且限帧放行时消费；不得缓存图像引用）。 */
  onFrame?: (frame: { data: Buffer; width: number; height: number }) => void;
  settleMs?: number;
  lingerMs?: number;
  secondMs?: number;
}

export type SessionInput = DesktopInput & { steps?: unknown };

export interface SessionPoint { x: number; y: number; local: { x: number; y: number } }
export interface SessionView { scale: number; width: number; height: number; left: number; top: number }

const SETTLE_MS = 200;
const SCROLL_STEPS: Record<string, [number, number]> = { up: [NOTCHES, 0], down: [-NOTCHES, 0], left: [0, -NOTCHES], right: [0, NOTCHES] };
const UIA_TEXT = UIA_OPS.join('、');

/** 横幅上的程序名：窗口标题优先，没有标题时退回 exe 名（去掉路径与 .exe 后缀）。 */
export function sessionAppLabel(entry: { title?: string; exe?: string } | undefined): string | undefined {
  if (!entry) return undefined;
  const title = entry.title?.trim();
  if (title) return title;
  const exe = entry.exe?.trim() ?? '';
  if (!exe) return undefined;
  const cut = exe.lastIndexOf('\\');
  const base = cut >= 0 ? exe.slice(cut + 1) : exe;
  const name = base.replace(/\.exe$/i, '').trim();
  return name || undefined;
}

export function createSessionDesktop(deps: SessionDesktopDeps) {
  let current: Listed | undefined;
  let view: SessionView | undefined;
  let shots = 0;
  let abort: AbortController | undefined;

  const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const wrap = (op: string, args: Record<string, unknown> = {}) => deps.helper.call(op, args).catch((error: unknown) => {
    throw new Error(`没做成：${error instanceof Error ? error.message : String(error)}`);
  });

  // 子会话存续期间横幅常驻：turns 的动作开始/收尾都会 sign(true/false)，这里只转发显示，
  // 忽略 sign(false) 的收尾闪烁（真正收起横幅由 computer 在 stopSession 里做一次）。
  async function signThrough(show: boolean, app?: string, task?: string): Promise<void> {
    if (!show || !deps.sign) return;
    try { await deps.sign(true, app ?? sessionAppLabel(current), task); }
    catch { /* 提示画不出来不该弄坏一次子会话操作 */ }
  }

  async function listing(): Promise<{ windows: Listed[]; foreground: number }> {
    const data = await wrap('windows', {});
    return { windows: (data.windows as Listed[] | undefined) ?? [], foreground: Number(data.foreground ?? 0) };
  }

  async function choose(app?: string): Promise<Listed> {
    const all = await listing();
    const name = typeof app === 'string' ? app.trim() : '';
    if (name) {
      const hit = windowsNamed(all.windows, name);
      if (!hit.length) throw new Error(`找不到叫「${name}」的窗口：先 open 它，或 desktop open 看现在开着哪些窗口`);
      current = hit[0];
      return hit[0];
    }
    if (current) {
      const same = all.windows.find(entry => entry.hwnd === current!.hwnd);
      if (!same) throw new Error(`窗口「${current.title}」不见了（关掉了、最小化了或收进了托盘）：先 open 它`);
      current = same;
      return same;
    }
    if (!all.windows.length) throw new Error('还没有窗口：先 open 一个程序，或用 app 指定一个窗口名');
    const fg = all.windows.find(entry => entry.hwnd === all.foreground);
    const picked = fg ?? largest(all.windows.filter(entry => !entry.owner)) ?? largest(all.windows);
    if (!picked) throw new Error('还没有窗口：先 open 一个程序，或用 app 指定一个窗口名');
    current = picked;
    return picked;
  }

  function shotFile(): string { return join(tmpdir(), `evolution-cu-session-${process.pid}-${++shots}.png`); }

  function keepShot(taken: Record<string, unknown>, file: string): DesktopResult {
    let data: Buffer;
    try { data = readFileSync(file); } finally { rmSync(file, { force: true }); }
    const width = Number(taken.width);
    const height = Number(taken.height);
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      throw new Error(`截图尺寸无效：${String(taken.width)}×${String(taken.height)}`);
    }
    const clientWidth = Number(taken.clientWidth ?? width);
    view = { scale: clientWidth / width, width, height, left: Number(taken.left ?? 0), top: Number(taken.top ?? 0) };
    if (deps.onFrame) {
      try { deps.onFrame({ data, width, height }); } catch { /* 预览投递失败不影响桌面动作 */ }
    }
    return { text: '', image: { data, mediaType: 'image/png' } };
  }

  function takeShot(target: Listed, taken: Record<string, unknown>, file: string, x: number | undefined, y: number | undefined, kind: 'window' | 'screen'): DesktopResult {
    const kept = keepShot(taken, file);
    const where = kind === 'window' ? `窗口「${target.title}」` : '整个屏幕';
    const covered = taken.covered === true;
    // A covered window may stop repainting, so the picture can be older than this moment; say so rather than pass it off
    // as the current screen.
    const doubt = covered && taken.foreground !== true
      ? '（注意：这个窗口现在被别的窗口挡着、也不是最前面的，有些程序被挡住会停止刷新，这张图可能不是最新的；要确认最新，先在子会话里 open 它。）'
      : '';
    return { text: `${where}的截图附在结果里（${view!.width}×${view!.height}）。按图上的像素用 rclick 带 x、y。${doubt}`, image: kept.image };
  }

  async function shotWindow(app?: string): Promise<DesktopResult> {
    const target = await choose(app);
    const file = shotFile();
    try {
      const taken = await wrap('shot', { hwnd: target.hwnd, file, edge: IMAGE_EDGE, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 });
      return takeShot(target, taken, file, undefined, undefined, 'window');
    } finally { rmSync(file, { force: true }); }
  }

  async function shotScreen(): Promise<DesktopResult> {
    const file = shotFile();
    try {
      const taken = await wrap('screen', { file, edge: IMAGE_EDGE, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 });
      const kept = keepShot(taken, file);
      return { text: `整个屏幕的截图附在结果里（${view!.width}×${view!.height}）。按图上的像素用 rclick 带 x、y。`, image: kept.image };
    } finally { rmSync(file, { force: true }); }
  }

  function point(x: unknown, y: unknown): SessionPoint {
    if (!view) throw new Error('还没看过屏幕：先 shot 或 screen 截图');
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) throw new Error('要给 x、y（截图上的像素）');
    if (x < 0 || y < 0 || x >= view.width || y >= view.height) throw new Error(`x、y 要在截图里面（${view.width}×${view.height}）`);
    const local = { x: Math.round(x * view.scale), y: Math.round(y * view.scale) };
    return { x: local.x + view.left, y: local.y + view.top, local };
  }

  async function after(done: string, quiet?: boolean): Promise<DesktopResult> {
    if (quiet === true) return { text: done };
    await pause(deps.settleMs ?? SETTLE_MS);
    let pic: DesktopResult | undefined;
    try { pic = await shotWindow(); } catch { pic = undefined; }
    return pic ? { text: `${done}\n${pic.text}`, ...(pic.image ? { image: pic.image } : {}) } : { text: done };
  }

  const run: Record<string, (input: SessionInput) => Promise<DesktopResult>> = {};

  run.shot = async input => shotWindow(input.app);
  run.screen = async () => shotScreen();

  run.uia = async input => {
    const op = typeof input.op === 'string' ? input.op.trim() : '';
    if (!op) throw new Error(`uia 要给 op：${UIA_TEXT}`);
    if (!(UIA_OPS as readonly string[]).includes(op)) throw new Error(`不认识的 uia op：${op}；可用：${UIA_TEXT}`);
    const target = await choose(input.app);
    if (op === 'list') {
      const args: Record<string, unknown> = { hwnd: target.hwnd, op: 'list' };
      if (typeof input.max === 'number' && Number.isFinite(input.max)) args.max = Math.floor(input.max);
      const data = await wrap('uia', args);
      return { text: uiaListText(data.uia, target.title ?? current?.title ?? '') };
    }
    const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
    if (!ref) throw new Error('uia 操作要给 ref：先用 desktop action=uia op=list 看界面元素的编号');
    if (op === 'setValue' && typeof input.value !== 'string') throw new Error('uia setValue 要给 value（字符串，可以是空的）');
    const args: Record<string, unknown> = { hwnd: target.hwnd, op, ref };
    if (op === 'setValue') args.value = input.value;
    if (op === 'wait') {
      const wanted = typeof input.value === 'string' ? input.value.trim() : '';
      args.value = wanted === 'gone' ? 'gone' : 'present';
      const seconds = typeof input.max === 'number' && Number.isFinite(input.max) ? input.max : 5;
      args.max = Math.min(10, Math.max(1, Math.round(seconds))) * 1000;
    }
    const data = await wrap('uia', args);
    const text = `已对「${target.title}」执行 ${op}。`;
    if (input.shot === true) return after(text, false);
    return { text };
  };

  run.rclick = async input => {
    await choose();
    const at = point(input.x, input.y);
    await wrap('rclick', { x: at.x, y: at.y, right: input.right === true, count: input.double ? 2 : 1, hold: holdMs(input.hold) });
    const done = input.hold === undefined ? '已点击。' : `已长按，按住 ${input.hold} 秒。`;
    return after(done, input.quiet);
  };

  run.rdrag = async input => {
    await choose();
    const from = point(input.x, input.y);
    const to = point(input.x2, input.y2);
    await wrap('rdrag', { x: from.x, y: from.y, x2: to.x, y2: to.y, right: input.right === true, hold: holdMs(input.hold) });
    return after(input.hold === undefined ? '已拖过去。' : `已按住 ${input.hold} 秒再拖过去。`, input.quiet);
  };

  run.rmove = async input => {
    await choose();
    const at = point(input.x, input.y);
    await wrap('rmove', { x: at.x, y: at.y });
    return after('已把鼠标移过去，没有点击。', input.quiet);
  };

  run.rtype = async input => {
    await choose();
    const text = typeof input.text === 'string' ? input.text : '';
    if (!text) throw new Error('text 不能是空的');
    let at: SessionPoint | undefined;
    if (input.x !== undefined || input.y !== undefined) { at = point(input.x, input.y); await wrap('rclick', { x: at.x, y: at.y, right: false, count: 1 }); }
    await wrap('rtype', input.stream === true ? { text, delay: 40 } : { text });
    if (input.submit === true) await wrap('rkey', { vk: VK.return, modifiers: [] });
    return after(input.submit === true ? '已输入并回车。' : '已输入。', input.quiet);
  };

  run.rkey = async input => {
    await choose();
    await wrap('rkey', { ...desktopKey(String(input.key ?? '')), hold: holdMs(input.hold) });
    return after(input.hold === undefined ? `已按 ${input.key}。` : `已按 ${input.key}，按住 ${input.hold} 秒。`, input.quiet);
  };

  run.rscroll = async input => {
    const step = SCROLL_STEPS[String(input.direction ?? '')];
    if (!step) throw new Error('direction 只能是 up、down、left 或 right');
    if (!view) throw new Error('还没看过屏幕：先 shot 或 screen 截图');
    await choose();
    const at = input.x === undefined && input.y === undefined ? point(view.width / 2, view.height / 2) : point(input.x, input.y);
    await wrap('rscroll', { x: at.x, y: at.y, up: step[0], right: step[1] });
    return after('已滚动。', input.quiet);
  };

  // Batch uses the shortest action names: in session mode they are the same child-session SendInput calls.
  run.click = run.rclick;
  run.drag = run.rdrag;
  run.move = run.rmove;
  run.type = run.rtype;
  run.press = run.rkey;
  run.scroll = run.rscroll;

  run.batch = async input => {
    const steps = parseBatch(input.steps);
    abort = new AbortController();
    try {
      const out = await runBatch(steps, {
        act: async step => {
          const handler = run[step.action];
          if (!handler) throw new Error(`不认识的 action：${step.action}`);
          return handler(step as SessionInput);
        },
        signal: abort.signal,
      });
      return out.image ? { text: out.text, image: out.image } : { text: out.text };
    } finally { abort = undefined; }
  };

  run.inspect = async input => ({
    text: await inspectWindow({ app: input.app, mode: 'session' }, {
      windows: async () => (await listing()).windows,
      call: (op, args = {}) => wrap(op, args),
      current: () => current ? { hwnd: current.hwnd, app: current.title } : undefined,
    }),
  });

  run.open = async input => {
    const url = typeof input.url === 'string' ? input.url.trim() : '';
    if (url) {
      if (!/^https?:\/\//.test(url)) throw new Error('url 要是 http:// 或 https:// 开头的网址');
      const opened = await wrap('url', { url, isolated: true });
      const isolated = Boolean(opened && opened.isolated === true);
      return { text: `已在子会话里打开 ${url}（${isolated ? '用子会话独立的浏览器配置，不占主桌面' : '用子会话的默认浏览器'}）。` };
    }
    if (typeof input.path === 'string' && input.path.trim()) {
      await wrap('launch', { path: input.path.trim() });
      return { text: `已让子会话启动 ${input.path.trim()}。` };
    }
    if (typeof input.file === 'string' && input.file.trim()) {
      await wrap('openfile', { file: input.file.trim() });
      return { text: `已让子会话打开 ${input.file.trim()}。` };
    }
    if (typeof input.app === 'string' && input.app.trim()) {
      const name = input.app.trim();
      const all = await listing();
      const named = windowsNamed(all.windows, name);
      if (named.length) { current = named[0]; return after(`已切到「${named[0].title}」。`); }
      await wrap('launch', { app: name });
      return { text: `已让子会话启动「${name}」；过一会儿 shot 看看。` };
    }
    const all = await listing();
    const titles = all.windows.map(entry => entry.title).filter(Boolean);
    return { text: `开着的窗口：${titles.join('、') || '（没有）'}。` };
  };

  const recording = createRecording({ call: (op, args = {}) => wrap(op, args), ...(deps.secondMs !== undefined ? { secondMs: deps.secondMs } : {}) });
  const watch = watching({
    recording,
    what: () => '整个屏幕',
    keep: '',
    target: async () => ({
      key: 'screen', app: '屏幕',
      capture: async (file, edge) => String((await wrap('screen', { file, edge, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 })).print ?? ''),
      space: async () => wrap('rkey', { vk: VK.space, modifiers: [] }),
    }),
  });
  run.record = input => watch.record(input);
  run.stop = () => watch.stop();
  run.review = input => watch.review(input);

  let sink: AuditSink | undefined;
  if (deps.audit) {
    const inner = deps.audit;
    sink = {
      record(entry: AuditEntry) { inner.record({ ...entry, mode: 'session', sessionId: deps.sessionId }); },
      screenshots: () => inner.screenshots(),
    };
  }

  const turns = createTurns<SessionInput>({
    run,
    sign: signThrough,
    recording,
    app: () => current?.title,
    about: () => current ? { exe: current.exe, title: current.title, hwnd: current.hwnd } : undefined,
    ...(sink ? { audit: sink } : {}),
    ...(deps.lingerMs !== undefined ? { lingerMs: deps.lingerMs } : {}),
  });

  function halt(): { cut: boolean; recording: boolean } {
    abort?.abort();
    const out = turns.halt();
    try { void deps.helper.stop?.(); } catch { /* the helper stop is best effort */ }
    return out;
  }

  return {
    mode: 'session' as const,
    sessionId: deps.sessionId,
    actions: turns.actions,
    act: turns.act,
    recent: turns.recent,
    halt,
    release: turns.release,
    halted: turns.halted,
    about: () => current ? { exe: current.exe, title: current.title, hwnd: current.hwnd } : undefined,
    windows: async () => (await listing()).windows,
    reset(): void { turns.reset(); view = undefined; current = undefined; recording.clear(); },
  };
}

export type SessionDesktop = ReturnType<typeof createSessionDesktop>;
