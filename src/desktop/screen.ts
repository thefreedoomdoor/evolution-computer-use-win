import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopKey, dragged, holdMs, IMAGE_EDGE, largest, NOTCHES, ocrHits, ocrLayoutText, ocrLineText, parseOcrAnswer, pressed, VK, windowsNamed, ZOOM_GROW, type DesktopInput, type Listed, type OcrBox, type OcrLine, type OcrPage } from './desktop.ts';
import { bannerText, readAppearance } from '../appearance.ts';
import type { AuditSink } from '../audit.ts';
import type { DesktopDriver } from './driver.ts';
import { createRecording } from './recording.ts';
import { createTurns, type DesktopResult } from './turns.ts';
import { inspectWindow } from './inspect.ts';
import { watching } from './watching.ts';
import type { L3Authorizer, L3Target } from './l3.ts';
import { drawnMarks, formatGridHint, formatMarkIndex, formatMonitor, formatSomHint, formatVirtual, markCenter, mergeMarks, ocrMarks, parseGrid, parseMonitors, parseOverlay, parseMonitorSpec, resolveCell, resolveMonitor, uiaMarks, type DrawnMark, type GridKind, type GridState, type Mark, type MarkInput, type MonitorsAnswer, type MonitorSpec, type Rect } from './marks.ts';

export type Screen = ReturnType<typeof createScreen>;
const SETTLE_MS = 400, APPEAR_MS = 10_000, WINDOWS_SHOWN = 30;
/** The last picture of the screen: how many screen pixels one picture pixel is, its size, and where the screen starts. */
interface View { scale: number; width: number; height: number; left: number; top: number; clientWidth: number; clientHeight: number }
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** OCR failure/not-found wording shared with desktop.ts (same contract). */
const OCR_NO_LANGUAGE_PACK_TEXT = 'OCR_NO_LANGUAGE_PACK：系统没有安装 OCR 语言包，读不了画面上的文字（装系统 OCR 语言包）：在 Windows「设置 → 时间和语言 → 语言」里添加中文或英文语言后重试。';
const OCR_UNAVAILABLE_FALLBACK = '系统 OCR 不可用';
function ocrFailure(answer: { code?: string; detail?: string }): Error {
  if (answer.code === 'OCR_NO_LANGUAGE_PACK') return new Error(OCR_NO_LANGUAGE_PACK_TEXT);
  return new Error(`OCR_UNAVAILABLE：${answer.detail?.trim() || OCR_UNAVAILABLE_FALLBACK}`);
}
const ocrOrder = (a: OcrBox, b: OcrBox): number => a.y - b.y || a.x - b.x;
const ocrCenter = (box: OcrBox): { x: number; y: number } => ({ x: Math.round(box.x + box.w / 2), y: Math.round(box.y + box.h / 2) });
function ocrNearestLines(lines: OcrLine[], query: string, limit = 3): string[] {
  const chars = [...new Set(query.trim().toLowerCase())].filter(ch => ch.trim());
  const entries: { text: string; index: number }[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const text = ocrLineText(line);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    entries.push({ text, index: entries.length });
  }
  const score = (text: string) => {
    if (!chars.length) return 0;
    const lower = text.toLowerCase();
    return chars.filter(ch => lower.includes(ch)).length / chars.length;
  };
  return entries
    .map(entry => ({ ...entry, score: score(entry.text) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map(entry => entry.text);
}
function ocrNotFound(query: string, lines: OcrLine[]): Error {
  const nearest = ocrNearestLines(lines, query);
  return new Error(`OCR_TEXT_NOT_FOUND：没找到「${query}」；最接近的行：${nearest.length ? nearest.map(text => `「${text}」`).join('、') : '（画面里没有识别到文字）'}`);
}

/** Here the agent has the whole computer: the sign stays up between the agent's steps, which take the agent a while to think out. */
const SCREEN_LINGER_MS = 30_000;

/**
 * Foreground mode: the user hands the agent the computer. The agent sees the whole screen and acts with the real mouse and
 * keyboard, so every program answers it, games and administrators' windows too. `hands` is the helper the user
 * approved as administrator: pictures, input and the sign go through it, so its stop key works over any window.
 * `eyes` is the ordinary helper: listing windows and starting programs stay out of the administrator's reach, so
 * nothing the agent opens runs as administrator. One action at a time; the user's stop works as in background mode.
 */
export function createScreen(deps: {
  hands: Pick<DesktopDriver, 'call'>; eyes: Pick<DesktopDriver, 'call'>;
  companion?(): string; signFault?(text: string | undefined): void;
  /** 审计：agent 在用户电脑上的每一步都记一条，给用户看的那个窗口读。 */
  audit?: AuditSink;
  /** L3: every real foreground input is authorized through this gate (sound + non-activating prompt + restore). */
  l3?: L3Authorizer;
  /** Optional target resolver; by default the foreground window is resolved from the helper. */
  l3Target?: () => Promise<L3Target> | L3Target;
  settleMs?: number; appearMs?: number; secondMs?: number; lingerMs?: number;
}) {
  const settleMs = deps.settleMs ?? SETTLE_MS, appearMs = deps.appearMs ?? APPEAR_MS;
  let view: View | undefined, shots = 0, front: string | undefined, frontInfo: { exe?: string; title?: string } | undefined, frontHwnd: number | undefined;
  /** Selected monitor (persisted until changed): undefined keeps the helper's whole-virtual-desktop default. */
  let monitorSpec: MonitorSpec | undefined;
  /** Stable key of the current screen view for lastMarks / lastGrid (`all` or `monitor:<id>`). */
  let monitorKey = 'all';
  let lastMarks: { target: string; marks: Mark[] } | undefined;
  let lastGrid: GridState | undefined;
  const wrap = (driver: Pick<DesktopDriver, 'call'>) => (op: string, args: Record<string, unknown> = {}) => driver.call(op, args).catch((error: unknown) => {
    throw new Error(`没做成：${error instanceof Error ? error.message : String(error)}`);
  });
  const hands = wrap(deps.hands), eyes = wrap(deps.eyes);
  const recording = createRecording({ call: hands, ...(deps.secondMs === undefined ? {} : { secondMs: deps.secondMs }) });
  const windows = async () => ((await eyes('windows')).windows as Listed[] | undefined) ?? [];

  /** A picture pixel to a screen pixel; outside the picture is refused. */
  function onScreen(x: unknown, y: unknown): { x: number; y: number; local: { x: number; y: number } } {
    if (!view) throw new Error('还没看过屏幕：先 desktop shot');
    if (typeof x !== 'number' || typeof y !== 'number') throw new Error('要给 x、y（截图上的像素）');
    if (x < 0 || y < 0 || x >= view.width || y >= view.height) throw new Error(`x、y 要在截图里面（${view.width}×${view.height}）`);
    const local = { x: Math.round(x * view.scale), y: Math.round(y * view.scale) };
    return { x: local.x + view.left, y: local.y + view.top, local };
  }
  /** Resolve desktop(click, mark: N) against the last SoM marks of this screen view: the mark's centre in full-image pixels. */
  function markPoint(value: unknown): { x: number; y: number } {
    const target = `screen:${monitorKey}`;
    if (!lastMarks || lastMarks.target !== target) throw new Error('还没有编号标注：先 desktop shot overlay:"som" 看带编号的截图，再 click mark');
    const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : NaN;
    if (Number.isNaN(n)) throw new Error('mark 要给编号（数字，从 1 开始）');
    const hit = lastMarks.marks.find(mark => mark.id === n);
    if (!lastMarks.marks.length) throw new Error('这次 som 标注没有可点的编号（画面里没有可标注的控件或文字）；先 desktop shot overlay:"som" 重新标注，或直接按坐标点');
    if (!hit) throw new Error(`没有编号 ${n} 的标注（这次标注共 ${lastMarks.marks.length} 个，编号 1..${lastMarks.marks.length}）；先 desktop shot overlay:"som" 重新标注`);
    return markCenter(hit);
  }
  const monitorArg = (): string | undefined => {
    if (monitorSpec === undefined) return undefined;
    if (monitorSpec === 'all') return 'all';
    if (monitorSpec === 'primary') return 'primary';
    return String(monitorSpec);
  };
  interface MonitorContext { key: string; helperArg?: string; note: string }
  /** Resolve the selected monitor against the helper's topology; undefined selection keeps the default (no extra call). */
  async function monitorContext(): Promise<MonitorContext> {
    if (monitorSpec === undefined) { monitorKey = 'all'; return { key: 'all', note: '' }; }
    let answer: MonitorsAnswer | undefined;
    try { answer = parseMonitors(await hands('monitors', {})); } catch { answer = undefined; }
    const resolved = resolveMonitor(answer, monitorSpec);
    monitorKey = resolved.key;
    const helperArg = resolved.helperArg;
    let note = '';
    if (answer) {
      if (monitorSpec === 'all') {
        note = `显示器 ${answer.monitors.length} 块：${answer.monitors.map(formatMonitor).join('；')}；${formatVirtual(answer.virtual)}`;
      } else {
        const chosen = resolved.monitor ?? answer.monitors.find(entry => entry.primary);
        note = `${chosen ? formatMonitor(chosen) : `显示器 ${helperArg ?? ''}`}；${formatVirtual(answer.virtual)}`;
      }
    }
    return { key: resolved.key, ...(helperArg ? { helperArg } : {}), note };
  }
  async function picture(region?: { x: number; y: number; w: number; h: number }, mark?: { x: number; y: number }, extra?: { overlay?: 'som' | 'grid'; marks?: DrawnMark[]; grid?: GridKind; monitor?: string }) {
    const file = join(tmpdir(), `evolution-cu-screen-${process.pid}-${++shots}.png`);
    const monitor = extra?.monitor ?? monitorArg();
    try {
      const shot = await hands('screen', {
        file, edge: IMAGE_EDGE, grow: region ? ZOOM_GROW : 1, ...(region ?? { x: 0, y: 0, w: 0, h: 0 }), markX: mark?.x ?? -1, markY: mark?.y ?? -1,
        ...(monitor ? { monitor } : {}),
        ...(extra?.overlay ? { overlay: extra.overlay } : {}),
        ...(extra?.marks ? { marks: extra.marks } : {}),
        ...(extra?.grid ? { grid: extra.grid } : {}),
      });
      const clientWidth = Number(shot.clientWidth);
      return {
        data: readFileSync(file), width: Number(shot.width), height: Number(shot.height), clientWidth,
        clientHeight: Number(shot.clientHeight ?? shot.clientWidth), left: Number(shot.left ?? 0), top: Number(shot.top ?? 0),
      };
    } finally { rmSync(file, { force: true }); }
  }
  const viewFrom = (taken: { width: number; height: number; clientWidth: number; clientHeight: number; left: number; top: number }): View => ({
    scale: taken.clientWidth / taken.width, width: taken.width, height: taken.height,
    left: taken.left, top: taken.top, clientWidth: taken.clientWidth, clientHeight: taken.clientHeight,
  });
  /** Fresh whole-screen picture for OCR: the screenshot file stays until the helper answers, then is always removed. */
  async function ocrCapture(): Promise<OcrPage> {
    const file = join(tmpdir(), `evolution-cu-screen-${process.pid}-${++shots}.png`);
    try {
      const monitor = monitorArg();
      const taken = await hands('screen', { file, edge: IMAGE_EDGE, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1, ...(monitor ? { monitor } : {}) });
      let raw: Record<string, unknown>;
      try { raw = await hands('ocr', { file }); }
      catch (error) {
        const why = (error instanceof Error ? error.message : String(error)).replace(/^没做成：/, '');
        throw new Error(/^OCR_/.test(why) ? why : `OCR_UNAVAILABLE：${why}`);
      }
      const answer = parseOcrAnswer(raw);
      if (answer.available !== true) throw ocrFailure(answer);
      const shotWidth = Number(taken.width), shotHeight = Number(taken.height), clientWidth = Number(taken.clientWidth), clientHeight = Number(taken.clientHeight ?? taken.clientWidth);
      const width = answer.width > 0 ? answer.width : shotWidth;
      const height = answer.height > 0 ? answer.height : shotHeight;
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 && Number.isFinite(clientWidth)) {
        view = { scale: clientWidth / width, width, height, left: Number(taken.left ?? 0), top: Number(taken.top ?? 0), clientWidth, clientHeight };
      }
      return { ...answer, width, height };
    } finally { rmSync(file, { force: true }); }
  }
  async function shot(said = '', mark?: { x: number; y: number }): Promise<DesktopResult> {
    const context = await monitorContext();
    const taken = await picture(undefined, mark, context.helperArg ? { monitor: context.helperArg } : undefined);
    if (mark) said += '图上的红圈是刚才点到的地方，没点中就看偏了多少，改了再点。';
    view = viewFrom(taken);
    lastGrid = undefined;
    const note = context.note ? `${context.note}\n` : '';
    return { text: `${said}${note}整个屏幕的截图附在结果里（${taken.width}×${taken.height}）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。`, image: { data: taken.data, mediaType: 'image/png' } };
  }
  /** The screen's SoM/grid overlay path: a fresh capture drawn by the helper, plus the index or grid hint. */
  async function visualShot(overlay: 'som' | 'grid', grid: '12x8' | '8x6'): Promise<DesktopResult> {
    const context = await monitorContext();
    const monitor = context.helperArg ? { monitor: context.helperArg } : {};
    const target = `screen:${context.key}`;
    if (overlay === 'grid') {
      const taken = await picture(undefined, undefined, { ...monitor, overlay: 'grid', grid });
      view = viewFrom(taken);
      lastMarks = undefined;
      lastGrid = { target, kind: grid, frame: { Fx: 0, Fy: 0, Fw: taken.width, Fh: taken.height, width: taken.width, height: taken.height } };
      const lines = ['已叠加网格。', formatGridHint(grid)];
      if (context.note) lines.push(context.note);
      return { text: `${lines.join('\n')}\n整个屏幕的截图附在结果里（${taken.width}×${taken.height}）。`, image: { data: taken.data, mediaType: 'image/png' } };
    }
    let page: OcrPage | undefined, ocrNote = '';
    try { page = await ocrCapture(); }
    catch (error) { ocrNote = `（OCR 不可用：${(error instanceof Error ? error.message : String(error)).replace(/^没做成：/, '')}；只标注了 UIA 控件）`; }
    const base = await picture(undefined, undefined, monitor);
    let uiaRaw: unknown;
    try {
      const data = await eyes('windows');
      const fg = Number(data.foreground ?? 0);
      if (fg) uiaRaw = ((await eyes('uia', { hwnd: fg, op: 'list', max: 500 })) as Record<string, unknown>).uia;
    } catch { uiaRaw = undefined; }
    const sx = base.clientWidth > 0 ? base.width / base.clientWidth : 1;
    const sy = base.clientHeight > 0 ? base.height / base.clientHeight : 1;
    const mapRect = (rect: Rect): Rect => ({ x: (rect.x - base.left) * sx, y: (rect.y - base.top) * sy, w: rect.w * sx, h: rect.h * sy });
    const uiaList: MarkInput[] = uiaRaw === undefined ? [] : uiaMarks(uiaRaw, mapRect, base.width, base.height);
    const ocrList: MarkInput[] = page ? ocrMarks(page.lines, page.width, page.height, base.width, base.height) : [];
    const marks = mergeMarks(uiaList, ocrList);
    const taken = await picture(undefined, undefined, { ...monitor, overlay: 'som', marks: drawnMarks(marks) });
    view = viewFrom(taken);
    lastGrid = undefined;
    lastMarks = { target, marks };
    const lines = [`已叠加编号标注：${marks.length} 个。`, '标记索引（整图像素；括号里是框中心）：', formatMarkIndex(marks), formatSomHint(marks.length)];
    if (context.note) lines.push(context.note);
    if (ocrNote) lines.push(ocrNote);
    return { text: `${lines.join('\n')}\n整个屏幕的截图附在结果里（${taken.width}×${taken.height}）。`, image: { data: taken.data, mediaType: 'image/png' } };
  }
  async function after(done: string, clicked?: { x: number; y: number }): Promise<DesktopResult> {
    await pause(settleMs);
    return shot(done, clicked);
  }

  async function waitFresh(before: Set<number>): Promise<Listed | undefined> {
    for (const deadline = Date.now() + appearMs; ;) {
      const fresh = (await windows()).filter(entry => !before.has(entry.hwnd) && !entry.minimized && entry.title);
      if (fresh.length) return largest(fresh);
      if (Date.now() >= deadline) return undefined;
      await pause(400);
    }
  }
  async function adopt(entry: Listed, app: string, said: string): Promise<DesktopResult> {
    if ((await hands('refocus', { hwnd: entry.hwnd })).refocused !== true) said += '没能把它放到最前面，看截图确认。\n';
    front = app; frontInfo = { exe: entry.exe, title: entry.title }; frontHwnd = entry.hwnd;
    return after(said);
  }
  async function closeWindow(): Promise<DesktopResult> {
    if (frontHwnd === undefined) throw new Error('还没有在最前面的窗口：先 desktop open 它');
    const closing = frontHwnd;
    await hands('rclose', {});
    for (const deadline = Date.now() + 4000; Date.now() < deadline;) {
      if (!(await windows()).some(entry => entry.hwnd === closing)) break;
      await pause(200);
    }
    if ((await windows()).some(entry => entry.hwnd === closing)) {
      throw new Error('没能关闭最前面的窗口：它还开着，可能这个窗口不接受关闭请求（例如模态对话框）。不要改用命令行；先点它的关闭按钮，或请用户手动关闭。');
    }
    front = undefined; frontInfo = undefined; frontHwnd = undefined; view = undefined;
    return { text: '已关闭最前面的窗口。' };
  }
  /** A program's window in front: an open one, then its tray icon, then the Start menu. */
  async function open(app?: string, url?: string, path?: string, file?: string): Promise<DesktopResult> {
    if (path?.trim() || file?.trim()) {
      const before = new Set((await windows()).map(entry => entry.hwnd));
      const exe = path ? path.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '') : '文档';
      if (path) await eyes('launch', { path }); else await eyes('openfile', { file });
      const entry = await waitFresh(before);
      if (!entry) throw new Error(`启动了 ${path ?? file}，但 ${appearMs / 1000} 秒内没有出现窗口`);
      return adopt(entry, exe, `已启动 ${path ?? file}（窗口：${entry.title}）；看截图确认。`);
    }
    if (url?.trim()) {
      const target = url.trim();
      if (!/^https?:\/\//i.test(target)) throw new Error('url 要是 http:// 或 https:// 开头的网址');
      if (app?.trim()) await open(app.trim());
      await hands('url', { url: target });
      await pause(1500);
      return after(`已让浏览器打开 ${target}，等页面加载；看截图确认。\n`);
    }
    const listed = await windows();
    if (!app?.trim()) {
      const titles = [...new Set(listed.map(entry => entry.title))].slice(0, WINDOWS_SHOWN);
      return { text: `开着的窗口：${titles.join('、') || '（没有）'}。收在托盘里的、没开的，写它的名字也能打开。` };
    }
    const name = app.trim(), before = new Set(listed.map(entry => entry.hwnd));
    let mine = windowsNamed(listed, name), told = '';
    if (!mine.length && (await eyes('tray', { name })).result === 'opened') { mine = await appear(name, before); told = '它收在托盘里，已经从托盘图标点开。\n'; }
    if (!mine.length) {
      const apps = ((await eyes('apps')).apps as { name: string; appId: string }[] | undefined) ?? [];
      const wanted = name.toLowerCase();
      const found = apps.find(entry => entry.name.toLowerCase() === wanted) ?? apps.find(entry => entry.name.toLowerCase().includes(wanted));
      if (!found) throw new Error(`找不到叫「${name}」的程序：开着的窗口、托盘图标和开始菜单里都没有。不带 app 调 desktop open 看看开着哪些`);
      await eyes('launch', { appId: found.appId });
      mine = await appear(found.name, before);
      if (!mine.length) throw new Error(`${found.name} 启动了，但 ${appearMs / 1000} 秒内没有出现窗口；过一会儿 desktop shot 看看`);
      told = `${found.name} 没开，已经启动。\n`;
    }
    const chosen = mine.find(entry => entry.title.toLowerCase() === name.toLowerCase()) ?? largest(mine.filter(entry => !entry.owner)) ?? largest(mine)!;
    if (chosen.minimized) await hands('restore', { hwnd: chosen.hwnd });
    if ((await hands('refocus', { hwnd: chosen.hwnd })).refocused !== true) told += '没能把它放到最前面，看截图确认。\n';
    front = name;
    frontInfo = { exe: chosen.exe, title: chosen.title };
    frontHwnd = chosen.hwnd;
    return after(told);
  }
  async function appear(name: string, before: Set<number>): Promise<Listed[]> {
    for (const deadline = Date.now() + appearMs; ;) {
      const listed = await windows();
      const mine = windowsNamed(listed, name);
      if (mine.length) return mine;
      if (Date.now() >= deadline) { const fresh = listed.filter(entry => !before.has(entry.hwnd)); return fresh.length === 1 ? fresh : []; }
      await pause(Math.min(500, appearMs));
    }
  }

  // The sign covers the whole screen here, and lives in the administrator helper so its stop key is heard over any window.
  async function sign(show: boolean): Promise<void> {
    if (!deps.companion) return;
    try {
      // 字和样式都由 appearance.json 说了算：{app} 换成现在最前面的那个程序。
      const banner = readAppearance().banner;
      await hands('sign', show
        ? { show: true, hwnd: 0, text: bannerText(front), hint: banner.hint, stop: banner.stop, stopped: banner.stopped, style: banner }
        : { show: false });
      deps.signFault?.(undefined);
    } catch (error) { deps.signFault?.(`操作提示没能显示：${error instanceof Error ? error.message : String(error)}`); }
  }
  const watch = watching({
    recording, what: () => '整个屏幕', keep: '',
    target: async () => ({
      key: 'screen', app: '屏幕',
      capture: async (file, edge) => String((await hands('screen', { file, edge, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 })).print ?? ''),
      space: () => hands('rkey', { vk: VK.space, modifiers: [] }),
    }),
  });

  const run: Record<string, (input: DesktopInput) => Promise<DesktopResult>> = {
    record: input => watch.record(input),
    stop: () => watch.stop(),
    review: input => watch.review(input),
    // 只读：看窗口该用哪条路；前台模式下同样走眼睛助手枚举窗口/class/uia，不点不动。
    inspect: async input => ({ text: await inspectWindow({ app: input.app }, { windows, call: (op, args = {}) => eyes(op, args), mode: () => 'foreground' }) }),
    open: input => open(input.app, input.url, input.path, input.file),
    // 自动关窗只在后台模式的任务里做；前台模式动的是用户的整个屏幕，不在这里自动关闭任何窗口。
    finish: async () => ({ text: '前台模式不做自动关窗（自动关闭本任务新开的窗口只在后台模式生效）。' }),
    shot: async input => {
      if (input.ocr === true) {
        const page = await ocrCapture();
        return { text: ocrLayoutText(page.width, page.height, page.lines) };
      }
      if (input.monitor !== undefined && input.monitor !== null && input.monitor !== '') {
        monitorSpec = parseMonitorSpec(input.monitor);
        lastMarks = undefined; lastGrid = undefined;
      }
      const overlay = parseOverlay(input.overlay);
      if (overlay !== 'none') return visualShot(overlay, overlay === 'grid' ? parseGrid(input.grid) : '12x8');
      return shot();
    },
    close: () => closeWindow(),
    // Read the whole screen's text by OCR: list where `text` appears (word boxes when possible) and the compact layout.
    locate_text: async input => {
      const page = await ocrCapture();
      const query = typeof input.text === 'string' ? input.text.trim() : '';
      const layout = ocrLayoutText(page.width, page.height, page.lines);
      if (!query) return { text: layout };
      const hits = ocrHits(page.lines, query);
      if (!hits.length) throw ocrNotFound(query, page.lines);
      const limit = Math.min(30, Math.max(1, typeof input.max === 'number' && Number.isFinite(input.max) ? Math.floor(input.max) : 10));
      const rows = hits.slice(0, limit).map((hit, i) => {
        const center = ocrCenter(hit);
        return `[${i + 1}] 「${ocrLineText(hit)}」(x=${Math.round(hit.x)},y=${Math.round(hit.y)},w=${Math.round(hit.w)},h=${Math.round(hit.h)}) 中心(${center.x},${center.y})`;
      });
      return { text: [...rows, layout].join('\n') };
    },
    // Click the match-th OCR box containing `text`, through the same onScreen mapping and rclick path as `click`.
    click_text: async input => {
      const query = typeof input.text === 'string' ? input.text.trim() : '';
      if (!query) throw new Error('click_text 要给 text（要点击的文字）');
      const match = typeof input.match === 'number' && Number.isFinite(input.match) ? Math.floor(input.match) : 1;
      if (match < 1) throw new Error('match 是从 1 开始的第几个匹配（默认 1）');
      const page = await ocrCapture();
      const hits = ocrHits(page.lines, query);
      if (!hits.length) throw ocrNotFound(query, page.lines);
      if (match > hits.length) throw new Error(`OCR_TEXT_NOT_FOUND：没找到「${query}」的第 ${match} 处（共 ${hits.length} 处匹配）`);
      const center = ocrCenter(hits[match - 1]!);
      const at = onScreen(center.x, center.y);
      await hands('rclick', { x: at.x, y: at.y, right: input.right === true, count: input.double ? 2 : 1, hold: holdMs(input.hold) });
      const note = hits.length > 1 ? `共 ${hits.length} 处匹配，点了第 ${match} 处。` : '';
      return after(`${note}${pressed('点击', input.hold)}`, at.local);
    },
    click: async input => {
      const target = input.mark !== undefined && input.mark !== null ? markPoint(input.mark) : { x: input.x, y: input.y };
      const at = onScreen(target.x, target.y);
      await hands('rclick', { x: at.x, y: at.y, right: input.right === true, count: input.double ? 2 : 1, hold: holdMs(input.hold) });
      return after(pressed('点击', input.hold), at.local);
    },
    drag: async input => {
      const from = onScreen(input.x, input.y), to = onScreen(input.x2, input.y2);
      await hands('rdrag', { x: from.x, y: from.y, x2: to.x, y2: to.y, right: input.right === true, hold: holdMs(input.hold) });
      return after(dragged(input.hold), to.local);
    },
    move: async input => {
      const at = onScreen(input.x, input.y);
      await hands('rmove', { x: at.x, y: at.y });
      return after('已把鼠标移过去，没有点击。', at.local);
    },
    type: async input => {
      if (typeof input.text !== 'string' || !input.text) throw new Error('text 不能是空的');
      const at = input.x !== undefined || input.y !== undefined ? onScreen(input.x, input.y) : undefined;
      if (at) await hands('rclick', { x: at.x, y: at.y, right: false, count: 1 });
      await hands('rtype', input.stream === true ? { text: input.text, delay: 40 } : { text: input.text });
      if (input.submit) await hands('rkey', { vk: VK.return, modifiers: [] });
      return after(input.submit ? '已输入并回车。' : '已输入。', at?.local);
    },
    press: async input => {
      await hands('rkey', { ...desktopKey(String(input.key ?? '')), hold: holdMs(input.hold) });
      return after(pressed(`按 ${input.key}`, input.hold));
    },
    scroll: async input => {
      const step = { up: [NOTCHES, 0], down: [-NOTCHES, 0], left: [0, -NOTCHES], right: [0, NOTCHES] }[String(input.direction)];
      if (!step) throw new Error('direction 只能是 up、down、left 或 right');
      if (!view) throw new Error('还没看过屏幕：先 desktop shot');
      const at = input.x === undefined && input.y === undefined ? onScreen(view.width / 2, view.height / 2) : onScreen(input.x, input.y);
      await hands('rscroll', { x: at.x, y: at.y, up: step[0], right: step[1] });
      return after('已滚动。');
    },
    zoom: async input => {
      if (input.cell !== undefined && input.cell !== null && input.cell !== '') {
        if (!view) throw new Error('还没看过屏幕：先 desktop shot');
        const target = `screen:${monitorKey}`;
        const resolved = resolveCell(input.cell, lastGrid, target);
        const fullView = view;
        const bx = Math.max(0, Math.round(resolved.full.x * fullView.scale));
        const by = Math.max(0, Math.round(resolved.full.y * fullView.scale));
        const bw = Math.max(1, Math.round(resolved.full.w * fullView.scale));
        const bh = Math.max(1, Math.round(resolved.full.h * fullView.scale));
        const part = await picture({ x: bx, y: by, w: bw, h: bh }, undefined, { overlay: 'grid', grid: '6x6' });
        lastMarks = undefined;
        lastGrid = { target, kind: '6x6', frame: { Fx: resolved.full.x, Fy: resolved.full.y, Fw: resolved.full.w, Fh: resolved.full.h, width: part.width, height: part.height } };
        const fxi = Math.round(resolved.full.x), fyi = Math.round(resolved.full.y), fwi = Math.round(resolved.full.w), fhi = Math.round(resolved.full.h);
        const text = `格 ${resolved.ref.cell}：这块在整图上的左上角是 (${fxi},${fyi})，大小 ${fwi}×${fhi}；这张局部图 ${part.width}×${part.height}。要看这块里第 (px,py) 点对应整图哪里：整图 x = ${fxi} + px×${fwi}/${part.width}，整图 y = ${fyi} + py×${fhi}/${part.height}；再用 desktop click 传整图坐标。\n${resolved.hint}`;
        return { text, image: { data: part.data, mediaType: 'image/png' } };
      }
      const from = onScreen(input.x, input.y).local, to = onScreen(input.x2, input.y2).local;
      if (!(to.x > from.x && to.y > from.y)) throw new Error('zoom 要给左上角 x、y 和右下角 x2、y2（截图上的像素）');
      const part = await picture({ x: from.x, y: from.y, w: to.x - from.x, h: to.y - from.y });
      return { text: '放大的局部附在结果里；在它上面量的坐标不能直接点，回到整张截图上点。', image: { data: part.data, mediaType: 'image/png' } };
    },
  };
  const L3_ACTIONS = new Set(['open', 'close', 'click', 'click_text', 'drag', 'move', 'type', 'press', 'scroll', 'record', 'stop']);
  async function l3TargetNow(): Promise<L3Target> {
    if (deps.l3Target) return await deps.l3Target();
    try {
      const data = await eyes('windows');
      const list = (data.windows ?? []) as Listed[];
      const fg = Number(data.foreground ?? 0);
      const hit = list.find(entry => Number(entry.hwnd) === fg);
      if (hit) return { hwnd: hit.hwnd, pid: hit.pid, exe: hit.exe, title: hit.title };
    } catch { /* fall through to screen */ }
    return { screen: true };
  }
  const gatedRun: Record<string, (input: DesktopInput) => Promise<DesktopResult>> = deps.l3
    ? Object.fromEntries(Object.entries(run).map(([name, fn]) => [name, async (input: DesktopInput) => {
        if (!L3_ACTIONS.has(name)) return fn(input);
        const target = await l3TargetNow();
        const out = await deps.l3!.execute({ target, action: name, scope: 'session', ...(input.reason ? { reason: input.reason } : {}) }, () => fn(input));
        if (out.restore && !out.restore.ok) return { ...out.result, text: `${out.result.text}（现场恢复不完整：${out.restore.detail}）`, warning: out.restore.detail };
        return out.result;
      }]))
    : run;
  const turns = createTurns<DesktopInput>({ run: gatedRun, sign, recording, app: () => front, about: () => frontInfo, ...(deps.audit ? { audit: deps.audit } : {}), lingerMs: deps.lingerMs ?? SCREEN_LINGER_MS });
  return {
    actions: turns.actions, act: turns.act, recent: turns.recent, halt: turns.halt, release: turns.release, halted: turns.halted,
    /** The program in front, for the per-app policies and the audit window. */
    about: () => front === undefined ? undefined : { app: front, exe: frontInfo?.exe, title: frontInfo?.title },
    /** Every window on the desktop, so a policy can name one by its executable. */
    windows: async () => windows(),
    /** When foreground mode is turned off: what the agent saw and recorded goes with it. */
    reset(): void { view = undefined; front = undefined; frontInfo = undefined; frontHwnd = undefined; monitorSpec = undefined; monitorKey = 'all'; lastMarks = undefined; lastGrid = undefined; recording.clear(); turns.reset(); },
  };
}
