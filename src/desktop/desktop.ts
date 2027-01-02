import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bannerText, readAppearance } from '../appearance.ts';
import type { AppEntry } from '../apps/index.ts';
import type { AuditSink } from '../audit.ts';
import type { DesktopDriver } from './driver.ts';
import { isRunning } from './processes.ts';
import { createRecording } from './recording.ts';
import { createTurns, type DesktopResult } from './turns.ts';
import { inspectWindow } from './inspect.ts';
import { policyPerception } from '../policies.ts';
import { diffControls, formatControlDelta, parseUiaElements, type ControlNode } from '../shared/delta.ts';
import { errorText } from '../shared/faults.ts';
import { watching } from './watching.ts';
import { drawnMarks, formatGridHint, formatMarkIndex, formatMonitor, formatSomHint, formatVirtual, markCenter, mergeMarks, monitorForRect, ocrMarks, parseGrid, parseMonitors, parseOverlay, resolveCell, uiaMarks, type DrawnMark, type GridKind, type GridState, type Mark, type MarkInput, type MonitorInfo, type MonitorsAnswer, type Rect } from './marks.ts';

export { STOPPED, type DesktopAction, type DesktopResult } from './turns.ts';

export type Desktop = ReturnType<typeof createDesktop>;
/** Shipped with the plugin: opens a document in a managed WinForms window when Windows has no default program. */
export const DOCUMENT_VIEWER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'document-viewer.ps1');

/** Best-effort Windows system directory lookup for safe simple executable names (no paths, spaces, or metacharacters). */
export function resolveSystemExecutable(name: string, env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): string | undefined {
  const trimmed = String(name ?? '').trim();
  if (!/^[a-z0-9_-]+(?:\.exe)?$/i.test(trimmed)) return undefined;
  const fileName = trimmed.toLowerCase().endsWith('.exe') ? trimmed : `${trimmed}.exe`;
  const systemRoot = env['SystemRoot'] || env['WINDIR'];
  if (!systemRoot) return undefined;
  for (const dir of [join(systemRoot, 'System32'), systemRoot]) {
    const candidate = join(dir, fileName);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * A window that went away between steps (closed, minimized, into the tray): still named by the tools, but there is
 * nothing left to picture. Only the uia path treats it as a finished action; every other action still reports it.
 */
export class WindowGone extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WindowGone';
  }
}

/** Long edge of a full shot: smaller means fewer vision tokens. Override with EVOCU_IMAGE_EDGE (256–2048). */
const shotEdge = (): number => {
  const n = Number(process.env.EVOCU_IMAGE_EDGE);
  return Number.isFinite(n) && n >= 256 && n <= 2048 ? Math.round(n) : 1024;
};
export const IMAGE_EDGE = shotEdge();
/** A zoomed crop keeps this long edge so zooming stays sharp even though the full shot is smaller. */
export const ZOOM_EDGE = 1280;
/** A zoomed part is enlarged at most this many times, past which it only gets blurrier. */
export const ZOOM_GROW = 4;
/** Progressive zoom: how many levels deep one full shot can be zoomed before a fresh full shot is needed. */
export const MAX_ZOOM_LEVEL = 6;
/** A zoomed frame smaller than this on either side is too blurry to help; a fresh region or the full shot is better. */
export const MIN_ZOOM_IMAGE = 48;
/** A region this small in full-image pixels is below the point where more magnification adds any detail. */
export const MIN_REGION_PX = 4;
const WINDOWS_SHOWN = 30;
/** How long a program has to repaint after input before the next picture; kept short so每步 reaction is fast. */
export const SETTLE_MS = 200;
const APPEAR_MS = 10_000, GIVE_BACK_TRIES = 3;
/** How often a launch/reveal is re-checked while waiting for a window, and how long to wait after a plain url. */
const POLL_MS = 150, URL_WAIT_MS = 800;
/** Mouse-wheel notches per scroll: about a screenful in most programs. */
export const NOTCHES = 3;
export const VK: Record<string, number> = {
  return: 0x0d, tab: 0x09, escape: 0x1b, space: 0x20, backspace: 0x08, delete: 0x2e, home: 0x24, end: 0x23,
  pageup: 0x21, pagedown: 0x22, left: 0x25, up: 0x26, right: 0x27, down: 0x28,
};
const MODIFIER_VK: Record<string, number> = { ctrl: 0x11, shift: 0x10, alt: 0x12 };
const KEY_ALIASES: Record<string, string> = { enter: 'return', esc: 'escape', pgup: 'pageup', pgdn: 'pagedown', del: 'delete' };
export const DESKTOP_KEYS = 'return、tab、escape、space、backspace、delete、home、end、pageup、pagedown、方向键 up/down/left/right、f1–f12、单个字母或数字，可加 ctrl+、shift+、alt+';

/** `owner` is the window it belongs to (0 for a main window): dialogs and panels such as WeChat's Moments composer. */
export interface Listed { hwnd: number; owner: number; pid: number; exe: string; title: string; minimized: boolean; width: number; height: number; elevated?: boolean }
interface Window { hwnd: number; pid: number; app: string; exe?: string; title?: string }
/** The last picture of the current window: how many window pixels one picture pixel is, its size, and the client origin. */
interface View { scale: number; width: number; height: number; left: number; top: number; clientWidth: number; clientHeight: number }
/** One OCR word or line box, in the picture's pixels (the same space desktop click takes). */
export interface OcrBox { text: string; x: number; y: number; w: number; h: number }
export interface OcrLine extends OcrBox { words: OcrBox[] }
export interface OcrPage { available: true; engine?: string; language?: string; width: number; height: number; lines: OcrLine[] }
export interface OcrUnavailable { available: false; code?: string; detail?: string }
export type OcrAnswer = OcrPage | OcrUnavailable;
export interface OcrHit extends OcrBox { word: boolean }
/** The bound window's live geometry from the helper's `winstate` op; used to notice a changed window mid-batch. */
export interface WinState { hwnd: number; title: string; exe: string; left: number; top: number; width: number; height: number }

/** `D:\\微信\\Weixin\\Weixin.exe` → `Weixin`; a Store app's id has no executable. */
const executable = (appId: string) => /([^\\/"]+)\.exe$/i.exec(appId)?.[1];
const area = (window: Listed) => window.width * window.height;
export const largest = (windows: Listed[]) => [...windows].sort((a, b) => area(b) - area(a))[0];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A key as people write it (`Enter`, `ctrl+f`) to its virtual-key code and modifiers; anything else is refused. */
export function desktopKey(text: string): { vk: number; modifiers: number[] } {
  const parts = text.toLowerCase().split('+').map(part => KEY_ALIASES[part.trim()] ?? part.trim());
  const last = parts.pop() ?? '';
  const vk = VK[last] ?? (/^f([1-9]|1[0-2])$/.test(last) ? 0x6f + Number(last.slice(1)) : /^[a-z0-9]$/.test(last) ? last.toUpperCase().charCodeAt(0) : undefined);
  if (vk === undefined || !parts.every(part => part in MODIFIER_VK)) throw new Error(`不认识按键 ${text}，可用：${DESKTOP_KEYS}`);
  return { vk, modifiers: parts.map(part => MODIFIER_VK[part]!) };
}

/** Actionable zero-focus guidance for common modifier shortcuts refused in background mode. */
export function backgroundModifierHint(rawKey: string): string | undefined {
  const normalized = rawKey.toLowerCase().split('+').map(part => KEY_ALIASES[part.trim()] ?? part.trim()).join('+');
  switch (normalized) {
    case 'ctrl+a': return '替代建议：改用 desktop uia op=setValue 直接重写文本，或先读控件文本。';
    case 'ctrl+c': return '替代建议：改用 desktop uia op=getText 或 desktop clipboard op=get 读取内容。';
    case 'ctrl+v': return '替代建议：改用 desktop paste、desktop type 或 desktop uia op=setValue 填入内容。';
    case 'ctrl+x': return '替代建议：先用 desktop uia op=getText 读取，再用 desktop uia op=setValue 置空。';
    case 'ctrl+s': return '替代建议：先用 desktop uia op=list 查找「保存」按钮/菜单并 invoke，或申请 L3 前台单次授权 / 切到子会话。';
    case 'ctrl+z': return '替代建议：先用 desktop uia op=list 查找「撤销」按钮/菜单并 invoke，或申请 L3 前台单次授权 / 切到子会话。';
    default: return undefined;
  }
}

/** The longest the agent can hold a button or a key: the helper does nothing else meanwhile, and cannot be stopped mid-press. */
export const MAX_HOLD_SECONDS = 10;
/** `hold` (seconds) as milliseconds, 0 for a plain press; out of range is refused. */
export function holdMs(hold: number | undefined): number {
  if (hold === undefined) return 0;
  if (!(hold > 0 && hold <= MAX_HOLD_SECONDS)) throw new Error(`hold 是按住的秒数，大于 0、最多 ${MAX_HOLD_SECONDS}`);
  return Math.round(hold * 1000);
}
/** What the agent is told it did: a press, or a press held for so long. */
/** What the agent is told after a drag: where it went, and how long it was held first. */
export const dragged = (hold: number | undefined) => hold === undefined ? '已拖过去。' : `已按住 ${hold} 秒再拖过去。`;
export const pressed = (what: string, hold: number | undefined) => hold === undefined ? `已${what}。` : `已${what === '点击' ? '长按' : what}，按住 ${hold} 秒。`;

/** The uia operations this build drives; anything else is refused with this list instead of guessed. */
export const UIA_OPS = ['list', 'invoke', 'setValue', 'select', 'toggle', 'expand', 'collapse', 'scrollIntoView', 'getText', 'wait'] as const;

/**
 * What uia list is shown as: one line per control, and the exact shape uia list returns. Every field is read
 * defensively because the helper's answer is only text; a missing field becomes an empty one, never a wrong claim.
 */
export function uiaListText(raw: unknown, fallbackTitle: string): string {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const elements = Array.isArray(data.elements) ? data.elements as Record<string, unknown>[] : [];
  if (!elements.length) return '这个窗口没有可列出的界面元素；可以试 desktop shot 或换用坐标点击。';
  const title = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : fallbackTitle;
  const count = typeof data.count === 'number' ? data.count : elements.length;
  const head = `窗口「${title}」的界面元素 ${count} 个（${data.truncated === true ? `只列了前 ${count} 个` : '全部'}）`;
  const line = (el: Record<string, unknown>) => {
    const text = (key: string) => typeof el[key] === 'string' ? el[key] as string : '';
    const number = (key: string) => typeof el[key] === 'number' && Number.isFinite(el[key]) ? el[key] as number : 0;
    const patterns = Array.isArray(el.patterns) && el.patterns.length ? `[${el.patterns.join(' ')}]` : '[]';
    return `${text('ref')} ${text('role')} "${text('name')}" id=${text('automationId')} ${patterns} @${number('x')},${number('y')} ${number('width')}x${number('height')}`;
  };
  return [head, ...elements.map(line)].join('\n');
}

const ocrNumber = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const ocrText = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Parse the helper's OCR answer defensively: a malformed answer is "OCR unavailable", never a made-up layout. */
export function parseOcrAnswer(raw: unknown): OcrAnswer {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (data.available !== true) {
    return {
      available: false,
      ...(typeof data.code === 'string' && data.code ? { code: data.code } : {}),
      ...(typeof data.detail === 'string' && data.detail ? { detail: data.detail } : {}),
    };
  }
  const lines: OcrLine[] = (Array.isArray(data.lines) ? data.lines as unknown[] : [])
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map(item => {
      const words: OcrBox[] = (Array.isArray(item.words) ? item.words as unknown[] : [])
        .filter((word): word is Record<string, unknown> => typeof word === 'object' && word !== null)
        .map(word => ({ text: ocrText(word.text), x: ocrNumber(word.x), y: ocrNumber(word.y), w: ocrNumber(word.w), h: ocrNumber(word.h) }));
      return { text: ocrText(item.text), x: ocrNumber(item.x), y: ocrNumber(item.y), w: ocrNumber(item.w), h: ocrNumber(item.h), words };
    });
  return {
    available: true,
    ...(typeof data.engine === 'string' && data.engine ? { engine: data.engine } : {}),
    ...(typeof data.language === 'string' && data.language ? { language: data.language } : {}),
    width: ocrNumber(data.width),
    height: ocrNumber(data.height),
    lines,
  };
}

const OCR_LAYOUT_LINES = 40, OCR_LAYOUT_CHARS = 2000;
/** One readable line of OCR text: whitespace folded so a layout entry stays on one line. */
export const ocrLineText = (line: OcrBox): string => line.text.replace(/\s+/g, ' ').trim();
/** Reading order for OCR boxes: top to bottom, then left to right. */
const ocrOrder = (a: OcrBox, b: OcrBox): number => a.y - b.y || a.x - b.x;
const ocrCenter = (box: OcrBox): { x: number; y: number } => ({ x: Math.round(box.x + box.w / 2), y: Math.round(box.y + box.h / 2) });

/** The compact text layout the agent reads when it asks for OCR instead of a picture. */
export function ocrLayoutText(width: number, height: number, lines: OcrLine[]): string {
  const header = `文字布局（图片 ${Math.round(width)}×${Math.round(height)}）：`;
  const rows = [...lines].filter(line => ocrLineText(line)).sort(ocrOrder).map(line => `[y=${Math.round(line.y)} x=${Math.round(line.x)}] ${ocrLineText(line)}`);
  const kept: string[] = [];
  let used = header.length;
  for (const row of rows) {
    if (kept.length >= OCR_LAYOUT_LINES) break;
    if (used + 1 + row.length > OCR_LAYOUT_CHARS) break;
    kept.push(row);
    used += 1 + row.length;
  }
  return [header, ...kept].join('\n');
}

/** Lines/words containing the query (case-insensitive, reading order); a matching word box is preferred over its whole line. */
export function ocrHits(lines: OcrLine[], query: string): OcrHit[] {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return [];
  const words: OcrHit[] = [];
  for (const line of lines) for (const word of line.words) {
    const text = ocrLineText(word);
    if (text && text.toLowerCase().includes(wanted)) words.push({ ...word, text, word: true });
  }
  if (words.length) return words.sort(ocrOrder);
  const rows: OcrHit[] = [];
  for (const line of lines) {
    const text = ocrLineText(line);
    if (text && text.toLowerCase().includes(wanted)) rows.push({ text, x: line.x, y: line.y, w: line.w, h: line.h, word: false });
  }
  return rows.sort(ocrOrder);
}

/** The lines closest to a query that was not found (shared characters first, then reading order). */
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

const OCR_NO_LANGUAGE_PACK_TEXT = 'OCR_NO_LANGUAGE_PACK：系统没有安装 OCR 语言包，读不了画面上的文字（装系统 OCR 语言包）：在 Windows「设置 → 时间和语言 → 语言」里添加中文或英文语言后重试。';
const OCR_UNAVAILABLE_FALLBACK = '系统 OCR 不可用';

function ocrFailure(answer: { code?: string; detail?: string }): Error {
  if (answer.code === 'OCR_NO_LANGUAGE_PACK') return new Error(OCR_NO_LANGUAGE_PACK_TEXT);
  return new Error(`OCR_UNAVAILABLE：${answer.detail?.trim() || OCR_UNAVAILABLE_FALLBACK}`);
}

function ocrNotFound(query: string, lines: OcrLine[]): Error {
  const nearest = ocrNearestLines(lines, query);
  return new Error(`OCR_TEXT_NOT_FOUND：没找到「${query}」；最接近的行：${nearest.length ? nearest.map(text => `「${text}」`).join('、') : '（画面里没有识别到文字）'}`);
}

/** The program's windows, by the agent's name for it: an exact title, the executable, then a title that starts with it. */
export function windowsNamed(windows: Listed[], name: string): Listed[] {
  const wanted = name.toLowerCase();
  const hit = windows.find(entry => entry.title.toLowerCase() === wanted) ?? windows.find(entry => entry.exe.toLowerCase() === wanted)
    ?? windows.find(entry => entry.title.toLowerCase().startsWith(wanted));
  return hit ? windows.filter(entry => entry.pid === hit.pid) : [];
}

/**
 * The agent's turn on the user's computer: one current window, its last picture, and what the agent did. The agent sees screenshots
 * and acts by their pixels, the way a person does. Input is posted to the window, so the user's pointer and focus
 * stay theirs; a window that is brought up or launched hands the focus straight back. One action at a time, in order.
 */
export function createDesktop(deps: {
  driver: Pick<DesktopDriver, 'call'>; running?(executable: string): Promise<boolean>; settleMs?: number; appearMs?: number; secondMs?: number;
  /** The agent's name on the banner the user sees while the agent acts; without it there is no banner. */
  companion?(): string;
  /** 当前桌面模式（inspect_window 的 session 路由建议用）。 */
  desktopMode?(): string;
  /** A banner that could not be drawn: said in the host's health, never a failed action of the agent's. */
  signFault?(text: string | undefined): void;
  /** 审计：agent 在用户电脑上的每一步都记一条，给用户看的那个窗口读。 */
  audit?: AuditSink;
  lingerMs?: number;
  /** 返回 true 时保持顶部胶囊常驻（与思考框/审计框同步出现和消失）。 */
  keepSign?(): boolean;
  /** Opens the address in the agent's own browser (CDP, behind other windows) and returns the page title; nothing is typed into the user's windows. */
  browse?(url: string): Promise<string | undefined>;
  /** 加密软件位置表：已知程序直接用 exe 路径启动，不必每次问开始菜单。 */
  apps?: { resolve(name: string): AppEntry | undefined };
}) {
  const running = deps.running ?? isRunning, settleMs = deps.settleMs ?? SETTLE_MS, appearMs = deps.appearMs ?? APPEAR_MS;
  let window: Window | undefined, view: View | undefined, shots = 0;
  /** The last picture's hash and whether an action (not just a look) preceded it, so an unchanged screen can be flagged. */
  let lastHash: string | undefined, expectChange = false;
  /** Last UIA control list for semantic delta observation (zero-screenshot fast path). */
  let lastUia: { hwnd: number; controls: ControlNode[] } | undefined;
  /** The agent browser's window, remembered so later pages keep being captured from the same background window. */
  let browseWindow: number | undefined;
  /** The program's windows as last seen, and the agent's last input: what changed after it, and how soon, is told to the agent. */
  let known: Map<number, string> | undefined, acted: { what: string; at: number } | undefined;
  /**
   * Windows present when this task began (captured at its first open), and the windows the agent opened during the task
   * that were not among them. At the task's end the opened ones are closed; a baseline window is never closed, and a
   * window the agent did not open is never registered. Both reset to undefined when the task ends.
   */
  let baseline: Set<number> | undefined;
  const openedThisTask = new Set<number>();
  /**
   * The current zoom frame, if the agent has zoomed since the last full shot: the region it shows, in the FULL image's
   * pixels (Fx,Fy,Fw,Fh), the frame's own pixel size, and how many levels deep it is. A fresh full shot clears it. It is
   * only a mapping for reading; `click`/`type` always take FULL-image pixels, so the frame never shifts their target.
   */
  let zoomCursor: { Fx: number; Fy: number; Fw: number; Fh: number; width: number; height: number; level: number } | undefined;
  /** Last SoM numbered marks, keyed by the window they were measured on (`window:<hwnd>`). */
  let lastMarks: { target: string; marks: Mark[] } | undefined;
  /** Last grid overlay, keyed to its frame in full-image pixels, for desktop(zoom, cell). */
  let lastGrid: GridState | undefined;
  /** The monitor the bound window was last seen on (recorded on visual overlay shots). */
  let windowMonitor: { hwnd: number; monitor: MonitorInfo } | undefined;
  /** 报过 ELEVATED 的窗口（管理员权限）；inspect_window 据此给 session 路由建议。 */
  const elevatedWindows = new Set<number>();

  const call = (op: string, args: Record<string, unknown> = {}) => deps.driver.call(op, args).catch((error: unknown) => {
    const why = error instanceof Error ? error.message : String(error);
    // Windows keeps an ordinary program away from an administrator's windows; background mode has no way round that.
    if (/ELEVATED/.test(why)) {
      const hwnd = typeof args.hwnd === 'number' ? args.hwnd : window?.hwnd;
      if (hwnd !== undefined) elevatedWindows.add(hwnd);
      throw new Error(`${window?.app ?? '这个窗口'}是以管理员权限运行的程序，后台模式截不到、也点不了它。要操作它，请先问用户同不同意切到 session 模式：desktop_mode(mode="session", confirm=true) 或把该应用策略设为 “session”（不占主桌面键鼠）；只有任务依赖主桌面已开的窗口、或子会话不可用时，才请用户同意切到前台模式。`);
    }
    if (/CLIPBOARD_BUSY/.test(why)) throw new Error('剪贴板被别的程序占着，这次没写进去；等一下再试。');
    if (/L3_SECURE_DESKTOP/.test(why)) throw new Error('当前处于锁屏、UAC 安全桌面或受保护界面，前台授权已拒绝（L3_SECURE_DESKTOP）；请解锁或处理弹窗后再试。');
    if (/SESSION_DISCONNECTED|RDP disconnected|child session.*disconnect/i.test(why)) {
      throw new Error('子会话连接已断开；请到插件设置页「子会话环境」重新检查并开启预览，或先切回后台模式。');
    }
    throw new Error(`没做成：${why}`);
  });
  const recording = createRecording({ call, ...(deps.secondMs === undefined ? {} : { secondMs: deps.secondMs }) });
  async function list(): Promise<{ windows: Listed[]; foreground: number }> {
    const data = await call('windows');
    return { windows: (data.windows as Listed[] | undefined) ?? [], foreground: Number(data.foreground ?? 0) };
  }
  /** Remember the windows that were already open when this task's first open ran; later opens are measured against it. */
  function ensureBaselineFrom(hwnds: Set<number>): void { if (!baseline) baseline = new Set(hwnds); }
  /** A window an `open` produced: task-new only if it was not already part of the baseline. */
  function registerOpened(hwnd: number): void { if (baseline && !baseline.has(hwnd)) openedThisTask.add(hwnd); }
  /**
   * The task is over: close every window it opened, keep every window that was there first, and say honestly what
   * happened. Reuses the ordinary close path (a window that vanishes is closed); a window that will not close is
   * reported by name, never counted as closed. Returns '' when there was nothing to close.
   */
  async function endTask(): Promise<string> {
    const ids = [...openedThisTask].filter(hwnd => !baseline || !baseline.has(hwnd));
    openedThisTask.clear();
    baseline = undefined;
    if (!ids.length) return '';
    const titles = new Map<number, string>();
    try { for (const entry of (await list()).windows) titles.set(entry.hwnd, entry.title || entry.exe || '某个窗口'); } catch { /* name them by hwnd below */ }
    for (const hwnd of ids) { try { await call('close', { hwnd }); } catch { /* reported by the re-list below */ } }
    let left = new Set(ids);
    for (const deadline = Date.now() + 4000; ;) {
      try { const have = new Set((await list()).windows.map(entry => entry.hwnd)); left = new Set(ids.filter(hwnd => have.has(hwnd))); }
      catch { left = new Set(ids); }
      if (!left.size || Date.now() >= deadline) break;
      await pause(200);
    }
    if (window && ids.includes(window.hwnd)) { window = undefined; view = undefined; }
    const name = (hwnd: number) => `「${titles.get(hwnd) ?? `窗口 ${hwnd}`}」`;
    const closedCount = ids.length - left.size;
    const parts: string[] = [];
    if (closedCount > 0) parts.push(`任务结束，已关闭本任务新开的 ${closedCount} 个窗口。`);
    if (left.size > 0) parts.push(`${[...left].map(name).join('、')} 关不掉（可能不接受关闭请求，比如模态对话框），请手动关闭。`);
    return parts.join('');
  }
  function current(): Window {
    if (!window) throw new Error('还没有打开窗口：先 desktop open 一个程序');
    return window;
  }
  /** A picture pixel to a window pixel; outside the picture is refused, it would land in some other window. */
  function onWindow(x: unknown, y: unknown): { x: number; y: number } {
    current();
    if (!view) throw new Error('还没看过这个窗口：先 desktop shot');
    if (typeof x !== 'number' || typeof y !== 'number') throw new Error('要给 x、y（截图上的像素）');
    if (x < 0 || y < 0 || x >= view.width || y >= view.height) throw new Error(`x、y 要在截图里面（${view.width}×${view.height}）`);
    return { x: Math.round(x * view.scale), y: Math.round(y * view.scale) };
  }
  /** Resolve desktop(click, mark: N) against the last SoM marks of this window: the mark's centre in full-image pixels. */
  function markPoint(value: unknown): { x: number; y: number } {
    const target = `window:${current().hwnd}`;
    if (!lastMarks || lastMarks.target !== target) throw new Error('还没有编号标注：先 desktop shot overlay:"som" 看带编号的截图，再 click mark');
    const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : NaN;
    if (Number.isNaN(n)) throw new Error('mark 要给编号（数字，从 1 开始）');
    const hit = lastMarks.marks.find(mark => mark.id === n);
    if (!lastMarks.marks.length) throw new Error('这次 som 标注没有可点的编号（画面里没有可标注的控件或文字）；先 desktop shot overlay:"som" 重新标注，或直接按坐标点');
    if (!hit) throw new Error(`没有编号 ${n} 的标注（这次标注共 ${lastMarks.marks.length} 个，编号 1..${lastMarks.marks.length}）；先 desktop shot overlay:"som" 重新标注`);
    return markCenter(hit);
  }

  /** A window that went away (closed, minimized, into the tray) is never pictured; the agent is told and opens it again. */
  async function visible(): Promise<{ open: Window; windows: Listed[] }> {
    const open = current(), { windows } = await list();
    const here = windows.find(entry => entry.hwnd === open.hwnd && !entry.minimized);
    if (here) { open.exe = here.exe; open.title = here.title; return { open, windows }; }
    window = undefined; view = undefined;
    throw new WindowGone(`${open.app} 的窗口不见了（关掉了、最小化了或收进了托盘）：先 desktop open 它`);
  }
  /** A picture holds one window only, so a dialog or panel the program opened beside it is named, or the agent would never know. */
  function others({ open, windows }: { open: Window; windows: Listed[] }): string {
    const titles = [...new Set(windows.filter(entry => entry.pid === open.pid && entry.hwnd !== open.hwnd && !entry.minimized).map(entry => `「${entry.title}」`))];
    return titles.length ? `\n${open.app} 还开着别的窗口：${titles.join('、')}，不在这张截图里；要操作它就 desktop open 它的标题。` : '';
  }
  /**
   * A dialog or panel opens a moment after the input that asked for it. By hand the agent never notices, since the agent looks
   * between steps; a replay does not wait unless the agent wrote it down. So each change is told with the time it took.
   */
  function changes({ open, windows }: { open: Window; windows: Listed[] }): string {
    const now = new Map(windows.filter(entry => entry.pid === open.pid && !entry.minimized).map(entry => [entry.hwnd, entry.title]));
    const before = known;
    known = now;
    if (!before || !acted) return '';
    const appeared = [...now].filter(([hwnd]) => !before.has(hwnd)).map(([, title]) => `「${title}」`);
    const gone = [...before].filter(([hwnd]) => !now.has(hwnd)).map(([, title]) => `「${title}」`);
    if (!appeared.length && !gone.length) return '';
    const what = [appeared.length ? `出现了${appeared.join('、')}` : '', gone.length ? `关掉了${gone.join('、')}` : ''].filter(Boolean).join('，');
    return `\n窗口变了：${what}（在上一次${acted.what}之后 ${((Date.now() - acted.at) / 1000).toFixed(1)} 秒内）。窗口是过一会儿才变的；存成操作时，用到它的那一步前面要加 wait，回放时步与步之间不停。`;
  }
  interface PictureExtra { overlay?: 'som' | 'grid'; marks?: DrawnMark[]; grid?: GridKind }
  type Taken = { data: Buffer; width: number; height: number; clientWidth: number; clientHeight: number; left: number; top: number; also: string; covered: boolean; foreground: boolean };
  const viewFrom = (taken: Pick<Taken, 'width' | 'height' | 'clientWidth' | 'clientHeight' | 'left' | 'top'>): View => ({
    scale: taken.clientWidth / taken.width, width: taken.width, height: taken.height,
    left: taken.left, top: taken.top, clientWidth: taken.clientWidth, clientHeight: taken.clientHeight,
  });
  async function picture(region?: { x: number; y: number; w: number; h: number }, mark?: { x: number; y: number }, extra?: PictureExtra): Promise<Taken> {
    const seen = await visible(), { hwnd } = seen.open;
    const file = join(tmpdir(), `evolution-cu-desktop-${process.pid}-${++shots}.png`);
    try {
      const shot = await call('shot', { hwnd, file, edge: region ? ZOOM_EDGE : IMAGE_EDGE, grow: region ? ZOOM_GROW : 1, ...(region ?? { x: 0, y: 0, w: 0, h: 0 }), markX: mark?.x ?? -1, markY: mark?.y ?? -1, ...(extra?.overlay ? { overlay: extra.overlay } : {}), ...(extra?.marks ? { marks: extra.marks } : {}), ...(extra?.grid ? { grid: extra.grid } : {}) });
      const clientWidth = Number(shot.clientWidth), clientHeight = Number(shot.clientHeight ?? shot.clientWidth);
      return {
        data: readFileSync(file), width: Number(shot.width), height: Number(shot.height), clientWidth, clientHeight,
        left: Number(shot.left ?? 0), top: Number(shot.top ?? 0), also: changes(seen) + others(seen), covered: shot.covered === true, foreground: shot.foreground === true,
      };
    } finally { rmSync(file, { force: true }); }
  }
  async function shot(said = '', mark?: { x: number; y: number }): Promise<DesktopResult> {
    const taken = await picture(undefined, mark);
    view = viewFrom(taken);
    // A fresh full shot is level 0: any progressive zoom the agent had goes back to the whole window.
    zoomCursor = undefined;
    // A fresh plain shot has no grid drawn on it: an older grid's cell cannot be zoomed from this frame.
    lastGrid = undefined;
    // Picture-diff: when the previous picture was taken after an action and this one is byte-identical, the action left
    // the window looking the same. That is a hint, not a failure — a click on a no-op or a slow repaint also does this.
    const hash = createHash('sha1').update(taken.data).digest('hex');
    const unchanged = expectChange && lastHash !== undefined && hash === lastHash;
    lastHash = hash; expectChange = false;
    // A covered window may stop repainting (browsers do), so its picture can be older than this moment. Say so: an
    // agent that trusts a stale frame clicks at the wrong place and reports the screen as unchanged when it is not.
    const doubt = taken.covered && !taken.foreground
      ? `（注意：这个窗口现在被别的窗口挡着、也不是最前面的，有些程序被挡住会停止刷新，这张图可能不是最新的；要确认最新，先 desktop open 它或者让用户切到前台再看。）`
      : '';
    const tiny = taken.width < 240 && taken.height < 160
      ? `（这个窗口只有 ${taken.width}×${taken.height}，很小：程序常留着同名的辅助窗口，这里可能不是主窗口；要主窗口就 desktop open 它真正的窗口名。）`
      : '';
    // 省时间/省 token：画面和上一步一模一样时，不再重复发同一张图——文字已说明没变，要看再 desktop shot。
    if (unchanged) {
      return { text: `${said}（画面和上一步操作前一模一样，没再附图：可能没生效、点偏了，或界面还没刷新；要看就用 desktop shot。）${doubt}${taken.also}` };
    }
    if (mark) said += '图上的红圈是刚才点到的地方，没点中就看偏了多少，改了再点。';
    return { text: `${said}${current().app} 的截图附在结果里（${taken.width}×${taken.height}）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。${tiny}${doubt}${taken.also}`, image: { data: taken.data, mediaType: 'image/png' } };
  }
  /** Monitor topology and which monitor the bound window mostly sits on (visual overlay shots only; never on the default path). */
  async function monitorSnapshot(hwnd: number): Promise<{ monitors?: MonitorsAnswer; monitor?: MonitorInfo }> {
    let monitors: MonitorsAnswer | undefined;
    try { monitors = parseMonitors(await call('monitors', {})); } catch { monitors = undefined; }
    if (!monitors) return {};
    let rect: Rect | undefined;
    try {
      const state = await call('winstate', { hwnd });
      const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
      const w = num(state.width), h = num(state.height);
      if (w > 0 && h > 0) rect = { x: num(state.left), y: num(state.top), w, h };
    } catch { rect = undefined; }
    return { monitors, monitor: rect ? monitorForRect(monitors, rect) : undefined };
  }
  /** window: visual overlay path (som/grid): mark the window's own picture and say what the overlay means. */
  async function visualShot(overlay: 'som' | 'grid', grid: '12x8' | '8x6'): Promise<DesktopResult> {
    const open = current();
    const target = `window:${open.hwnd}`;
    const snapshot = await monitorSnapshot(open.hwnd);
    let monitorNote = '';
    if (snapshot.monitor) {
      windowMonitor = { hwnd: open.hwnd, monitor: snapshot.monitor };
      monitorNote = `窗口所在${formatMonitor(snapshot.monitor)}${snapshot.monitors ? `（${formatVirtual(snapshot.monitors.virtual)}）` : ''}`;
    }
    if (overlay === 'grid') {
      const taken = await picture(undefined, undefined, { overlay: 'grid', grid });
      view = viewFrom(taken);
      zoomCursor = undefined;
      lastMarks = undefined;
      lastGrid = { target, kind: grid, frame: { Fx: 0, Fy: 0, Fw: taken.width, Fh: taken.height, width: taken.width, height: taken.height } };
      const lines = ['已叠加网格。', formatGridHint(grid)];
      if (monitorNote) lines.push(monitorNote);
      return { text: `${lines.join('\n')}\n${open.app} 的截图附在结果里（${taken.width}×${taken.height}）。${taken.also}`, image: { data: taken.data, mediaType: 'image/png' } };
    }
    let page: OcrPage | undefined, ocrNote = '';
    try { page = await ocrCapture(); }
    catch (error) { ocrNote = `（OCR 不可用：${errorText(error)}；只标注了 UIA 控件）`; }
    const base = await picture();
    const baseView = viewFrom(base);
    let uiaRaw: unknown;
    try { uiaRaw = (await call('uia', { hwnd: open.hwnd, op: 'list', max: 500 })).uia; } catch { uiaRaw = undefined; }
    const mapRect = (rect: Rect): Rect => {
      const sx = baseView.clientWidth > 0 ? baseView.width / baseView.clientWidth : 1;
      const sy = baseView.clientHeight > 0 ? baseView.height / baseView.clientHeight : 1;
      return { x: (rect.x - baseView.left) * sx, y: (rect.y - baseView.top) * sy, w: rect.w * sx, h: rect.h * sy };
    };
    const uiaList: MarkInput[] = uiaRaw === undefined ? [] : uiaMarks(uiaRaw, mapRect, base.width, base.height);
    const ocrList: MarkInput[] = page ? ocrMarks(page.lines, page.width, page.height, base.width, base.height) : [];
    const marks = mergeMarks(uiaList, ocrList);
    const taken = await picture(undefined, undefined, { overlay: 'som', marks: drawnMarks(marks) });
    view = viewFrom(taken);
    zoomCursor = undefined;
    lastGrid = undefined;
    lastMarks = { target, marks };
    const lines = [`已叠加编号标注：${marks.length} 个。`, '标记索引（整图像素；括号里是框中心）：', formatMarkIndex(marks), formatSomHint(marks.length)];
    if (monitorNote) lines.push(monitorNote);
    if (ocrNote) lines.push(ocrNote);
    return { text: `${lines.join('\n')}\n${open.app} 的截图附在结果里（${taken.width}×${taken.height}）。${taken.also}`, image: { data: taken.data, mediaType: 'image/png' } };
  }
  /** The shared zoom crop: a region already in full-image pixels, optionally with the 6x6 subgrid. */
  async function zoomRegion(full: View, Fx: number, Fy: number, Fw: number, Fh: number, extra?: { grid?: GridKind; note?: string }): Promise<DesktopResult> {
    if (Fw < MIN_REGION_PX || Fh < MIN_REGION_PX) throw new Error(`这块太小了（在整图上只有 ${Math.round(Fw)}×${Math.round(Fh)} 像素），看不清；给大一点的区域，或直接在整图上点。`);
    const clientW = Math.round(full.width * full.scale), clientH = Math.round(full.height * full.scale);
    const wx = Math.max(0, Math.min(clientW - 1, Math.round(Fx * full.scale)));
    const wy = Math.max(0, Math.min(clientH - 1, Math.round(Fy * full.scale)));
    const ww = Math.max(1, Math.min(clientW - wx, Math.round(Fw * full.scale)));
    const wh = Math.max(1, Math.min(clientH - wy, Math.round(Fh * full.scale)));
    const part = await picture({ x: wx, y: wy, w: ww, h: wh }, undefined, extra?.grid ? { overlay: 'grid', grid: extra.grid } : undefined);
    if (part.width < MIN_ZOOM_IMAGE || part.height < MIN_ZOOM_IMAGE) throw new Error(`这块放大后只有 ${part.width}×${part.height} 像素，太糊了；给大一点的区域，或直接回整图点。`);
    const level = (zoomCursor ? zoomCursor.level : 0) + 1;
    zoomCursor = { Fx, Fy, Fw, Fh, width: part.width, height: part.height, level };
    const fxi = Math.round(Fx), fyi = Math.round(Fy), fwi = Math.round(Fw), fhi = Math.round(Fh);
    let text = `第 ${level} 级放大（整图 ${full.width}×${full.height}）。这块在整图上的左上角是 (${fxi},${fyi})，大小 ${fwi}×${fhi}；这张局部图 ${part.width}×${part.height}。要看这块里第 (px,py) 点对应整图哪里：整图 x = ${fxi} + px×${fwi}/${part.width}，整图 y = ${fyi} + py×${fhi}/${part.height}；再用 desktop click 传整图坐标。`;
    if (extra?.note) text += `\n${extra.note}`;
    return { text, image: { data: part.data, mediaType: 'image/png' } };
  }
  /**
   * Fresh full-window picture for OCR: the same picture path as `shot` (same edge and scaling), then the helper's OCR
   * on that file. The file is removed after the helper answers; coordinates are in this picture's pixels.
   */
  async function ocrCapture(): Promise<OcrPage> {
    const seen = await visible(), { hwnd } = seen.open;
    const file = join(tmpdir(), `evolution-cu-desktop-${process.pid}-${++shots}.png`);
    try {
      const taken = await call('shot', { hwnd, file, edge: IMAGE_EDGE, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 });
      let raw: Record<string, unknown>;
      try { raw = await call('ocr', { file }); }
      catch (error) {
        const why = errorText(error).replace(/^没做成：/, '');
        throw new Error(/^OCR_/.test(why) ? why : `OCR_UNAVAILABLE：${why}`);
      }
      const answer = parseOcrAnswer(raw);
      if (answer.available !== true) throw ocrFailure(answer);
      const shotWidth = Number(taken.width), shotHeight = Number(taken.height), clientWidth = Number(taken.clientWidth), clientHeight = Number(taken.clientHeight ?? taken.clientWidth);
      const width = answer.width > 0 ? answer.width : shotWidth;
      const height = answer.height > 0 ? answer.height : shotHeight;
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 && Number.isFinite(clientWidth)) {
        view = { scale: clientWidth / width, width, height, left: Number(taken.left ?? 0), top: Number(taken.top ?? 0), clientWidth, clientHeight };
        zoomCursor = undefined;
      }
      return { ...answer, width, height };
    } finally { rmSync(file, { force: true }); }
  }
  /** OCR availability and layout rows for inspect_window; never throws. */
  async function ocrForInspect(hwnd: number): Promise<{ available: boolean; code?: string; language?: string; lines?: string[] }> {
    const file = join(tmpdir(), `evolution-cu-desktop-${process.pid}-${++shots}.png`);
    try {
      const taken = await call('shot', { hwnd, file, edge: IMAGE_EDGE, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 });
      const answer = parseOcrAnswer(await call('ocr', { file }));
      if (answer.available !== true) return { available: false, code: answer.code ?? 'OCR_UNAVAILABLE' };
      const width = answer.width > 0 ? answer.width : Number(taken.width) || 0;
      const height = answer.height > 0 ? answer.height : Number(taken.height) || 0;
      const rows = ocrLayoutText(width, height, answer.lines).split('\n').slice(1);
      return { available: true, ...(answer.language ? { language: answer.language } : {}), lines: rows };
    } catch { return { available: false, code: 'OCR_UNAVAILABLE' }; } finally { rmSync(file, { force: true }); }
  }
  /**
   * After acting the agent sees the result: a wrong click is caught by the agent, not assumed fine. With `quiet` the
   * agent skips the picture (and the settle wait) for a burst of sure actions and takes one shot at the end — fewer
   * images and fewer wasted tokens when it does not need to look between every step.
   */
  async function after(done: string, clicked?: { x: number; y: number }, quiet = false, observe?: DesktopInput['observe']): Promise<DesktopResult> {
    if (quiet || observe === 'none') return { text: done };
    if (observe === 'delta' && window) {
      await pause(Math.min(settleMs, 80));
      try {
        const data = await call('uia', { hwnd: window.hwnd, op: 'list', max: 200 });
        const nextControls = parseUiaElements(data.uia);
        const header = `${done}${window.title ?? window.app}`;
        if (!lastUia || lastUia.hwnd !== window.hwnd) {
          lastUia = { hwnd: window.hwnd, controls: nextControls };
          return { text: `${header}\n（已建立控件基线：${nextControls.length} 个；无附图）` };
        }
        const diff = diffControls(lastUia.controls, nextControls);
        lastUia = { hwnd: window.hwnd, controls: nextControls };
        return { text: formatControlDelta(header, diff) };
      } catch (error) {
        return { text: `${done}（delta 读取失败：${errorText(error)}；请改用 desktop shot 或 observe:"full"）` };
      }
    }
    await pause(settleMs);
    expectChange = true;
    return shot(done, clicked);
  }

  /** Waits for a window of the program to show up, as one does after a click on the tray or a launch. */
  async function appear(name: string, exe: string | undefined, before: Set<number>): Promise<Listed[]> {
    for (const deadline = Date.now() + appearMs; ;) {
      const { windows } = await list();
      const fresh = windows.filter(entry => !before.has(entry.hwnd));
      const mine = windowsNamed(windows, name).length ? windowsNamed(windows, name)
        : exe ? windows.filter(entry => entry.exe.toLowerCase() === exe.toLowerCase()) : [];
      if (mine.length) return mine;
      if (Date.now() >= deadline) return fresh.length === 1 ? fresh : [];
      await pause(Math.min(POLL_MS, appearMs));
    }
  }
  /** The user's window goes back in front; a sentence for the agent when that did not work. */
  // 红线说明（AGENTS.md 红线 2 的唯一例外）：后台启动 / 从托盘唤起（fromTray）/ 打开文档（openDocument）时，ShellExecute 或程序自己会
  // 把它带到前台，这里是把焦点「还回去」——唯一会动前台的路径，且只在确实被抢走后才调 refocus（helper 里 front==to 会直接返回，不调 SetForegroundWindow）。
  async function giveBack(foreground: number): Promise<string> {
    if (!foreground) return '原来在前面的是桌面，焦点留在新窗口上。';
    // The program pulls itself to the front a moment after its window shows (WeChat from the tray does), which undoes
    // a hand-back made too early; so it is checked after a pause and made again.
    for (let attempt = 0; attempt < GIVE_BACK_TRIES; attempt++) {
      await pause(settleMs);
      await call('refocus', { hwnd: foreground });
      await pause(settleMs);
      if ((await list()).foreground === foreground) return '焦点还给了用户原来的窗口。';
    }
    return '焦点没能还给用户原来的窗口。';
  }
  /**
   * A program closed to the tray has no window, and launching it again opens a second copy (WeChat 4.x does), so
   * its tray icon is clicked: that is the program showing itself, which a window forced visible from outside is not.
   */
  async function fromTray(name: string, foreground: number, before: Set<number>): Promise<{ windows: Listed[]; told: string }> {
    const cursor = (await call('cursor')).cursor;
    const tray = await call('tray', { name });
    if (tray.result !== 'opened') return { windows: [], told: '' };
    const windows = await appear(name, undefined, before);
    if (!windows.length) throw new Error(`点了 ${name} 的托盘图标，但 ${appearMs / 1000} 秒内没有出现它的窗口`);
    const moved = JSON.stringify(tray.cursor) !== JSON.stringify(cursor) ? '（用户的鼠标位置变了，可能是用户自己在动。）' : '';
    return { windows, told: `它收在托盘里，已经从托盘图标点开；${await giveBack(foreground)}${moved}\n` };
  }
  async function launch(name: string, foreground: number, before: Set<number>): Promise<{ windows: Listed[]; told: string }> {
    // 软件位置表里有就用它：把完整的 exe 路径交给 Windows，比从开始菜单猜 appId 可靠，也不受语言影响。
    const known = deps.apps?.resolve(name);
    if (known?.exe && existsSync(known.exe)) {
      const exe = known.exe.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
      if (await running(exe)) throw new Error(`${known.name} 开着，但没有窗口，托盘里也找不到它的图标；再启动会多开一个，所以不启动。请用户把它打开。`);
      await call('launch', { path: known.exe, args: known.args ?? '' });
      const windows = await appear(known.name, exe, before);
      if (!windows.length) throw new Error(`${known.name} 启动了，但 ${appearMs / 1000} 秒内没有出现窗口`);
      return { windows, told: `${known.name} 没开，已经从软件位置表启动；${await giveBack(foreground)}\n` };
    }
    const apps = ((await call('apps')).apps as { name: string; appId: string }[] | undefined) ?? [];
    const wanted = name.toLowerCase();
    const app = apps.find(entry => entry.name.toLowerCase() === wanted) ?? apps.find(entry => entry.name.toLowerCase().includes(wanted));
    if (!app) {
      // Safe fallback for built-in Windows executables (e.g. `notepad`, `calc`) when localized Start menu names differ.
      const sysExe = resolveSystemExecutable(name);
      if (sysExe) {
        const exe = sysExe.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
        if (await running(exe)) throw new Error(`${name} 开着，但没有窗口，托盘里也找不到它的图标；再启动会多开一个，所以不启动。请用户把它打开。`);
        await call('launch', { path: sysExe, args: '' });
        const windows = await appear(name, exe, before);
        if (!windows.length) throw new Error(`${name} 启动了，但 ${appearMs / 1000} 秒内没有出现窗口`);
        return { windows, told: `${name} 没开，已从系统目录启动；${await giveBack(foreground)}\n` };
      }
      throw new Error(`找不到叫「${name}」的程序：开着的窗口、托盘图标和开始菜单里都没有。不带 app 调 desktop open 看看开着哪些`);
    }
    const exe = executable(app.appId);
    if (exe && await running(exe)) throw new Error(`${app.name} 开着，但没有窗口，托盘里也找不到它的图标；再启动会多开一个，所以不启动。请用户把它打开。`);
    await call('launch', { appId: app.appId });
    const windows = await appear(app.name, exe, before);
    if (!windows.length) throw new Error(`${app.name} 启动了，但 ${appearMs / 1000} 秒内没有出现窗口`);
    return { windows, told: `${app.name} 没开，已经启动；${await giveBack(foreground)}\n` };
  }
  /** Waits for whichever window the launch or document open produced; a new window is not a known title yet. */
  async function waitFresh(before: Set<number>): Promise<Listed | undefined> {
    for (const deadline = Date.now() + appearMs; ;) {
      const fresh = (await list()).windows.filter(entry => !before.has(entry.hwnd) && !entry.minimized && entry.title);
      if (fresh.length) return largest(fresh);
      if (Date.now() >= deadline) return undefined;
      await pause(POLL_MS);
    }
  }
  async function observeBound(chosen: Listed, name: string, told: string, observe?: DesktopInput['observe']): Promise<DesktopResult> {
    if (observe === 'none') {
      return { text: `${told}已绑定窗口「${chosen.title || name}」。` };
    }
    if (observe === 'delta') {
      try {
        const data = await call('uia', { hwnd: chosen.hwnd, op: 'list', max: 200 });
        lastUia = { hwnd: chosen.hwnd, controls: parseUiaElements(data.uia) };
        return { text: `${told}${uiaListText(data.uia, chosen.title || name)}` };
      } catch (error) {
        return { text: `${told}已绑定窗口「${chosen.title || name}」（delta 读取失败：${errorText(error)}；请用 desktop shot）。` };
      }
    }
    return shot(told);
  }
  async function adopt(entry: Listed, app: string, said: string, observe?: DesktopInput['observe']): Promise<DesktopResult> {
    if (window?.pid !== entry.pid) known = undefined;
    window = { hwnd: entry.hwnd, pid: entry.pid, app, exe: entry.exe, title: entry.title };
    view = undefined;
    registerOpened(entry.hwnd);
    if (observe === 'none' || observe === 'delta') return observeBound(entry, app, said, observe);
    return shot(said);
  }
  async function launchPath(path: string, observe?: DesktopInput['observe']): Promise<DesktopResult> {
    const before = new Set((await list()).windows.map(entry => entry.hwnd));
    ensureBaselineFrom(before);
    const front = (await list()).foreground;
    const exe = path.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
    await call('launch', { path });
    const entry = await waitFresh(before);
    if (!entry) throw new Error(`启动了 ${path}，但 ${appearMs / 1000} 秒内没有出现窗口`);
    await giveBack(front);
    const label = exe || path;
    const said = observe === 'none' || observe === 'delta' ? `已启动 ${path}；` : `已启动 ${path}（窗口：${entry.title}）；看截图确认。`;
    return adopt(entry, label, said, observe);
  }
  async function openDocument(file: string, observe?: DesktopInput['observe']): Promise<DesktopResult> {
    if (!existsSync(file)) throw new Error(`要打开的文档不存在：${file}`);
    const snapshot = await list();
    const before = new Set(snapshot.windows.map(entry => entry.hwnd));
    const front = snapshot.foreground;
    ensureBaselineFrom(before);
    let executable = '';
    try { executable = String((await call('assoc', { file })).executable ?? ''); } catch { executable = ''; }
    if (!executable) {
      await call('viewer', { file, script: DOCUMENT_VIEWER_SCRIPT, title: `Evolution CU Viewer - ${file}` });
      const entry = await waitFresh(before);
      if (!entry) throw new Error(`用内置查看器打开了 ${file}，但 ${appearMs / 1000} 秒内没有出现窗口`);
      await giveBack(front);
      const adopted = await adopt(entry, '文档', `系统没有为 ${file} 关联默认程序（warning），已用插件内置查看器打开（窗口：${entry.title}）；看截图确认。`, observe);
      return { ...adopted, warning: `系统没有为 ${file} 关联默认程序；已用插件内置查看器完成打开/关闭。` };
    }
    await call('openfile', { file });
    const entry = await waitFresh(before);
    if (!entry) throw new Error(`用默认程序打开了 ${file}，但 ${appearMs / 1000} 秒内没有出现窗口`);
    await giveBack(front);
    return adopt(entry, '文档', `已用默认程序打开 ${file}（窗口：${entry.title}）；看截图确认。`, observe);
  }
  async function closeWindow(): Promise<DesktopResult> {
    const open = current();
    await call('close', { hwnd: open.hwnd });
    for (const deadline = Date.now() + 4000; Date.now() < deadline;) {
      const { windows } = await list();
      if (!windows.some(entry => entry.hwnd === open.hwnd)) break;
      await pause(200);
    }
    if ((await list()).windows.some(entry => entry.hwnd === open.hwnd)) {
      throw new Error(`没能关闭 ${open.app} 的窗口：它还开着，可能这个窗口不接受关闭请求（例如模态对话框）。不要改用命令行；先点它的关闭按钮，或请用户手动关闭。`);
    }
    window = undefined; view = undefined;
    return { text: `已关闭 ${open.app} 的窗口。` };
  }
  async function open(app?: string, url?: string, path?: string, file?: string, observe?: DesktopInput['observe']): Promise<DesktopResult> {
    if (path?.trim()) return launchPath(path.trim(), observe);
    if (file?.trim()) return openDocument(file.trim(), observe);
    // 用户自己的 Edge/Chrome 无法从后台窗口输入（Chromium 丢弃投递的按键），ShellExecute 又会把它带到前台。
    // 所以网址交给插件内置的 Chromium 无头浏览器（CDP 驱动）：默认没有桌面窗口，用户不动鼠标、不丢焦点。
    if (url?.trim()) {
      const target = url.trim();
      if (!/^https?:\/\//i.test(target)) throw new Error('url 要是 http:// 或 https:// 开头的网址');
      if (deps.browse) {
        const before = await list();
        const started = new Set(before.windows.map(entry => entry.hwnd));
        ensureBaselineFrom(started);
        const title = await deps.browse(target);
        let now = await list();
        const pick = () => (browseWindow !== undefined ? now.windows.find(entry => entry.hwnd === browseWindow) : undefined)
          ?? now.windows.find(entry => !started.has(entry.hwnd) && (!title || entry.title.startsWith(title)))
          ?? now.windows.find(entry => !!title && entry.title.startsWith(title));
        let chosen = pick();
        for (let tries = 0; !chosen && tries < 16; tries++) { await pause(POLL_MS); now = await list(); chosen = pick(); }
        if (chosen) {
          browseWindow = chosen.hwnd;
          window = { hwnd: chosen.hwnd, pid: chosen.pid, app: '后台浏览器' };
          view = undefined;
          registerOpened(chosen.hwnd);
          const steady = now.foreground === before.foreground ? '，前台窗口没有变' : '';
          return shot(`已在后台浏览器打开 ${target}（标题：${title ?? '未知'}）${steady}；看截图确认。`);
        }
        return { text: `已在内置 Chromium 无头浏览器打开 ${target}；该运行时默认不创建桌面窗口，用 page_read/page_shot 查看页面。` };
      }
      if (app?.trim()) await open(app.trim());
      if (!baseline) ensureBaselineFrom(new Set((await list()).windows.map(entry => entry.hwnd)));
      await call('url', { url: target });
      await pause(URL_WAIT_MS);
      if (window) return shot(`已让浏览器打开 ${target}，等页面加载；看截图确认。`);
      return { text: `已让默认浏览器打开 ${target}。` };
    }
    const { windows, foreground } = await list();
    if (!app?.trim()) {
      const titles = [...new Set(windows.map(entry => entry.title))].slice(0, WINDOWS_SHOWN);
      return { text: `开着的窗口：${titles.join('、') || '（没有）'}。收在托盘里的、没开的，写它的名字也能打开。` };
    }
    const name = app.trim(), before = new Set(windows.map(entry => entry.hwnd));
    ensureBaselineFrom(before);
    let mine = windowsNamed(windows, name), told = '';
    if (!mine.length) ({ windows: mine, told } = await fromTray(name, foreground, before));
    if (!mine.length) ({ windows: mine, told } = await launch(name, foreground, before));
    // The agent's name may be one window's own title (a panel such as 朋友圈); otherwise the program's main window.
    // Among exact title matches the largest wins: programs leave small helper windows carrying the same title, and the
    // first one in enumeration order is often a 160x28 panel rather than the window a person means.
    const titled = largest(mine.filter(entry => entry.title.toLowerCase() === name.toLowerCase() && !entry.minimized));
    let chosen = titled ?? largest(mine.filter(entry => !entry.minimized && !entry.owner)) ?? largest(mine.filter(entry => !entry.minimized));
    if (!chosen) {
      const minimized = largest(mine)!;
      if ((await call('restore', { hwnd: minimized.hwnd })).restored !== true) throw new Error(`${name} 最小化着，还原不出来`);
      chosen = minimized;
      told += '它原来最小化着，已经还原，没有抢用户的焦点。\n';
    }
    // Switching between one program's windows keeps what was seen; another program starts afresh.
    if (window?.pid !== chosen.pid) known = undefined;
    window = { hwnd: chosen.hwnd, pid: chosen.pid, app: name, exe: chosen.exe, title: chosen.title };
    view = undefined;
    registerOpened(chosen.hwnd);
    return observeBound(chosen, name, told, observe);
  }

  // The sign: a banner the program words (never the agent's text) and a frame around the window the agent is on, while the agent acts.
  async function sign(show: boolean): Promise<void> {
    if (!deps.companion || (show && !window)) return;
    try {
      // 字和样式都由 appearance.json 说了算：{app} 换成 agent 正在操作的程序名。
      const banner = readAppearance().banner;
      await deps.driver.call('sign', show && window
        ? { show: true, hwnd: window.hwnd, text: bannerText(window.app), hint: banner.hint, stop: banner.stop, stopped: banner.stopped, style: banner }
        : { show: false });
      deps.signFault?.(undefined);
    } catch (error) { deps.signFault?.(`操作提示没能显示：${error instanceof Error ? error.message : String(error)}`); }
  }
  const watch = watching({
    recording, what: app => ` ${app} 的窗口`, keep: '窗口不能最小化、不能收进托盘。',
    target: async () => {
      const { open: target } = await visible();
      return {
        key: `window:${target.hwnd}`, app: target.app,
        capture: async (file, edge) => String((await call('shot', { hwnd: target.hwnd, file, edge, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 })).print ?? ''),
        space: () => call('key', { hwnd: target.hwnd, vk: VK.space, modifiers: [] }),
      };
    },
  });

  /**
   * Some toolkits draw their own controls and read only the real Windows input queue, so PostMessage'd mouse/key messages
   * are silently dropped: Java AWT/Swing, Tk, Chromium/Electron/Edge, WebView2 (Wails/Go) and Qt. The user has decided
   * background mode must neither borrow the real pointer nor switch to the foreground on its own, so stop here and tell
   * the agent to ask the user instead of trying a shell command to work around it.
   */
  const REAL_INPUT_ONLY: [RegExp, string][] = [
    [/^(?:SunAwt|java)/i, 'Java/AWT/Swing'],
    [/^Tk(?:TopLevel|Child)?$/i, 'Tk'],
    [/^Chrome_WidgetWin_/i, 'Chromium/Electron/Edge'],
    [/^WailsWebviewWindow$/i, 'WebView2（Wails/Go 等）'],
    [/^Qt\d*QWindow/i, 'Qt'],
    [/^GlassWndClass$/i, 'JavaFX'],
  ];
  async function refuseRealInputOnly(hwnd: number, what: string): Promise<void> {
    const { className } = await call('class', { hwnd });
    const hit = REAL_INPUT_ONLY.find(([pattern]) => pattern.test(String(className ?? '')));
    if (!hit) return;
    // 浏览器内核（Chromium/Electron/Edge）里是网页：UIA 只看得到外壳，别让 agent 去 uia list 白费时间——
    // 网页交给 agent 自己的专用浏览器（CDP）用 page_* 做；只有真要动用户已开的那扇页面才谈前台。
    if (hit[1] === 'Chromium/Electron/Edge') {
      throw new Error(`这个程序（Chromium/Electron/Edge）是浏览器内核，后台模式的消息注入动不了它；UIA 也只列得出浏览器外壳（标签、菜单），列不出网页内容。网页任务不要对它 uia list：改用 agent 自己的专用浏览器（CDP）——desktop action=open 带 url，或直接 page_open 打开这个网址，再用 page_read/page_click/page_type/page_eval 操作，需要登录时用 page_shot 把登录页/二维码截给用户扫。不要改用命令行，也不要自行切前台。只有确实要操作用户「已经打开的」这扇 Edge 页面时，才请用户同意切到前台模式（或把该应用策略设为“只能前台”）。若是新开、无状态的网页任务而 page_* 也不行，优先请用户同意切到 session 模式：desktop_mode(mode="session", confirm=true)，或把该应用策略设为 “session”（不占主桌面键鼠）。`);
    }
    throw new Error(`这个程序（${hit[1]}）不处理后台模拟的${what}，后台模式的消息注入动不了它。不要改用命令行，也不要自行切到前台。先试 uia：desktop action=uia op=list 看它的控件和编号，再按 ref 用 invoke/setValue 等操作；uia 也不行，优先请用户同意切到 session 模式：desktop_mode(mode="session", confirm=true)，或把该应用策略设为 “session”（不占主桌面键鼠，适合新开/无状态任务）；只有任务依赖主桌面已开的窗口、或子会话不可用时，才请用户同意切到前台模式（或把该应用策略设为“只能前台”）。`);
  }
  const run: Record<string, (input: DesktopInput) => Promise<DesktopResult>> = {
    record: input => watch.record(input),
    stop: () => watch.stop(),
    review: input => watch.review(input),
    // 只读：看一个窗口该用哪条路（无障碍文字 / 截图 / 网页 CDP），不点不动、不抢焦点。
    inspect: async input => {
      const bound = window;
      return { text: await inspectWindow({ app: input.app }, {
        windows: async () => (await list()).windows,
        call: (op, args = {}) => call(op, args),
        current: () => window ? { hwnd: window.hwnd, app: window.app } : undefined,
        perception: entry => policyPerception({ exe: entry.exe, title: entry.title, app: input.app }),
        mode: () => deps.desktopMode?.(),
        elevated: entry => elevatedWindows.has(entry.hwnd) || entry.elevated === true,
        ...(bound ? { ocr: () => ocrForInspect(bound.hwnd) } : {}),
      }) };
    },
    open: input => open(input.app, input.url, input.path, input.file, input.observe),
    // 结束本任务：关掉这次任务里 agent 新打开的窗口，开始前就在的窗口原样保留。没开过新窗口就什么也不做。
    finish: async () => ({ text: (await endTask()) || '本任务没有新打开需要关闭的窗口（一开始就开着的窗口都保持原样）。' }),
    shot: async input => {
      if (input.ocr === true) {
        const page = await ocrCapture();
        expectChange = false;
        return { text: ocrLayoutText(page.width, page.height, page.lines) };
      }
      if (input.monitor !== undefined && input.monitor !== null && input.monitor !== '') {
        throw new Error('monitor 只能用于 screen（全屏/前台/子会话）模式选择显示器；窗口模式用 desktop open 绑定窗口，截图永远是那个窗口的客户区，不能选显示器。');
      }
      const overlay = parseOverlay(input.overlay);
      if (overlay !== 'none') return visualShot(overlay, overlay === 'grid' ? parseGrid(input.grid) : '12x8');
      return shot();
    },
    click: async input => {
      const target = input.mark !== undefined && input.mark !== null ? markPoint(input.mark) : { x: input.x, y: input.y };
      const at = onWindow(target.x, target.y);
      await refuseRealInputOnly(current().hwnd, '点击');
      await call('click', { hwnd: current().hwnd, ...at, right: input.right === true, count: input.double ? 2 : 1, hold: holdMs(input.hold) });
      return after(pressed('点击', input.hold), at, input.quiet === true, input.observe);
    },
    // Read the current window's text by OCR: list where `text` appears (word boxes when possible) and the compact layout.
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
    // Click the match-th OCR box containing `text`, through the same onWindow mapping and click path as `click`.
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
      const at = onWindow(center.x, center.y);
      await refuseRealInputOnly(current().hwnd, '点击');
      await call('click', { hwnd: current().hwnd, ...at, right: input.right === true, count: input.double ? 2 : 1, hold: holdMs(input.hold) });
      const note = hits.length > 1 ? `共 ${hits.length} 处匹配，点了第 ${match} 处。` : '';
      return after(`${note}${pressed('点击', input.hold)}`, at, input.quiet === true, input.observe);
    },
    drag: async input => {
      const from = onWindow(input.x, input.y), to = onWindow(input.x2, input.y2);
      await refuseRealInputOnly(current().hwnd, '拖动');
      await call('drag', { hwnd: current().hwnd, x: from.x, y: from.y, x2: to.x, y2: to.y, right: input.right === true, hold: holdMs(input.hold) });
      return after(dragged(input.hold), to, input.quiet === true, input.observe);
    },
    move: async input => {
      const at = onWindow(input.x, input.y);
      await refuseRealInputOnly(current().hwnd, '移动鼠标');
      await call('move', { hwnd: current().hwnd, ...at });
      return after('已把鼠标移过去，没有点击。', at, input.quiet === true, input.observe);
    },
    // UI Automation: the other road for programs that drop posted input. It only walks the open window's own subtree,
    // never activates it, never moves the real pointer, and never falls back to anything on its own.
    uia: async input => {
      const open = current();
      const op = typeof input.op === 'string' ? input.op.trim() : '';
      const OPS = 'list、invoke、setValue、select、toggle、expand、collapse、scrollIntoView、getText、wait';
      if (!op) throw new Error(`uia 要给 op：${OPS}`);
      if (!(UIA_OPS as readonly string[]).includes(op)) throw new Error(`不认识的 uia op：${op}；可用：${OPS}`);
      if (op === 'list') {
        const args: Record<string, unknown> = { hwnd: open.hwnd, op: 'list' };
        if (typeof input.max === 'number' && Number.isFinite(input.max)) args.max = Math.floor(input.max);
        const data = await call('uia', args);
        lastUia = { hwnd: open.hwnd, controls: parseUiaElements(data.uia) };
        return { text: uiaListText(data.uia, open.title ?? open.app) };
      }
      const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
      if (!ref) throw new Error('uia 操作要给 ref：先用 desktop action=uia op=list 看界面元素的编号');
      if (op === 'setValue' && typeof input.value !== 'string') throw new Error('uia setValue 要给 value（字符串，可以是空的）');
      const args: Record<string, unknown> = { hwnd: open.hwnd, op, ref };
      if (op === 'setValue') args.value = input.value;
      // wait: value "gone" waits for the control to disappear; max is the timeout in seconds (default 5, at most 10).
      if (op === 'wait') {
        if (typeof input.value === 'string' && input.value.trim()) args.value = input.value.trim() === 'gone' ? 'gone' : 'present';
        const seconds = typeof input.max === 'number' && Number.isFinite(input.max) ? input.max : 5;
        args.max = Math.min(10, Math.max(1, Math.round(seconds))) * 1000;
      }
      const data = await call('uia', args);
      const done = (data.uia && typeof data.uia === 'object' ? data.uia : {}) as Record<string, unknown>;
      if (op === 'getText') {
        const name = typeof done.name === 'string' && done.name ? done.name : ref;
        if (done.has !== true) return { text: `「${name}」没有可读取的文字（既没有值也没有文本）；可以 desktop shot 看一眼。` };
        const text = typeof done.text === 'string' ? done.text : '';
        const how = done.how === 'value' ? '值' : done.how === 'name' ? '名称' : '文本';
        return { text: `「${name}」现在的${how}（${text.length} 个字符）：\n${text}` };
      }
      if (op === 'wait') {
        const name = ref;
        if (done.reached === true) return { text: `「${name}」${done.want === 'gone' ? '已经消失了' : '已经出现了'}。` };
        return { text: `等了 ${Number(done.waited ?? 0) / 1000} 秒，「${name}」${done.want === 'gone' ? '还在' : '还没出现'}；可以 desktop shot 看一眼再决定。` };
      }
      const name = typeof done.name === 'string' && done.name ? done.name : ref;
      const role = typeof done.role === 'string' && done.role ? done.role : '控件';
      const gone = done.gone === true ? '（操作后这个控件消失了）' : '';
      let text = `已对「${name}」（${role}）执行 ${op}。${gone}`;
      // 兜底：helper 现在会在任何前台变化时直接报错；旧 helper 返回 focusStolen 时也按失败处理，绝不当成功。
      if (done.focusStolen === true) throw new Error('uia 操作改变了前台窗口，可能抢了用户焦点；后台模式不允许，已按失败处理。这一步可能已部分生效，先 desktop shot 确认；改用前台模式（先征得用户同意）或后台 click/type。');
      // 能读字就不截图：动作做完顺手 getText 读回，把结果写进文字；读不到就算了，不吹。
      if (op === 'setValue' || op === 'select' || op === 'toggle' || op === 'invoke' || op === 'expand' || op === 'collapse') {
        try {
          const read = await call('uia', { hwnd: open.hwnd, op: 'getText', ref });
          const said = (read.uia && typeof read.uia === 'object' ? read.uia : {}) as Record<string, unknown>;
          if (said.has === true && typeof said.text === 'string') {
            const flat = said.text.replace(/\s+/g, ' ').trim();
            text += ` 读回：「${flat.length > 120 ? flat.slice(0, 120) + '…' : flat}」`;
          }
        } catch { /* 读回是可选的，读不到不算这一步失败 */ }
      }
      try {
        // uia 默认只回文字、不附图；要看画面再给 shot:true（或另发 desktop shot）。
        if (input.shot !== true) {
          // 不截图，但仍然看一眼窗口还在不在：它自己关掉了就解绑并如实说，不能默默留着旧绑定。
          try { await visible(); }
          catch (error) {
            if (error instanceof WindowGone) return { text: `${text}（操作后这个窗口关掉了，窗口绑定已解除。）` };
            throw error;
          }
          return { text };
        }
        return await after(text, undefined, false);
      } catch (error) {
        // The action itself has landed — the control went away because its window closed — and only the picture is
        // missing. Nothing else is tolerated here: every other failure still travels out as it did.
        if (!(error instanceof WindowGone)) throw error;
        return { text: `${text}（操作后这个窗口关掉了，窗口绑定已解除。）` };
      }
    },
    close: () => closeWindow(),
    // Park the current window off every monitor so it no longer covers the user, while it stays readable/clickable
    // (PrintWindow renders it, PostMessage still targets it). Only a window THIS task opened may be parked: a window
    // that was already open is the user's, and is never moved.
    offscreen: async () => {
      const open = current();
      if (!openedThisTask.has(open.hwnd)) throw new Error(`只把本任务里用 open 打开、当前绑定的窗口移到屏幕外；「${open.app}」是任务开始前就开着的窗口，不动它。`);
      const data = await call('offscreen', { hwnd: open.hwnd });
      if (data.moved !== true) throw new Error(`没能把「${open.app}」的窗口移到屏幕外`);
      return { text: `已把「${open.app}」的窗口移到屏幕外（不遮挡用户），它仍然可读可点；要放回来用 desktop onscreen。` };
    },
    onscreen: async () => {
      const open = current();
      const data = await call('onscreen', { hwnd: open.hwnd });
      if (data.moved !== true) throw new Error(`没能把「${open.app}」的窗口放回屏幕`);
      return { text: `已把「${open.app}」的窗口放回原来的位置。` };
    },
    type: async input => {
      if (typeof input.text !== 'string' || !input.text) throw new Error('text 不能是空的');
      const at = input.x !== undefined || input.y !== undefined ? onWindow(input.x, input.y) : undefined;
      await refuseRealInputOnly(current().hwnd, '键盘输入');
      if (at) await call('click', { hwnd: current().hwnd, ...at, right: false, count: 1 });
      await call('type', { hwnd: current().hwnd, text: input.text, delay: input.stream === true ? 45 : 0 });
      if (input.submit) await call('key', { hwnd: current().hwnd, vk: VK.return, modifiers: [] });
      return after(
        (input.submit ? '已输入并回车。' : '已输入。')
        + (at ? '' : '（未指定 x、y；后台模式若目标编辑区未获焦点可能未写入，请看截图确认或传 x、y 先点编辑区，也可改用 uia setValue。）'),
        at,
        input.quiet === true,
        input.observe,
      );
    },
    // The user's shared text buffer: get is passive; set replaces what they copied; paste drops it into the window's
    // focused control. None of these moves the real pointer or takes the foreground.
    clipboard: async input => {
      const op = typeof input.op === 'string' ? input.op.trim() : '';
      if (op === 'get') {
        const data = await call('clipget');
        if (data.present !== true) return { text: '剪贴板里现在没有文字（可能是图片、文件或空的）。' };
        const text = typeof data.text === 'string' ? data.text : '';
        return { text: text ? `剪贴板里的文字（${text.length} 个字符）：\n${text}` : '剪贴板里是空的文字。' };
      }
      if (op === 'set') {
        if (typeof input.text !== 'string') throw new Error('clipboard op=set 要给 text（要放进剪贴板的文字，可以是空的）');
        await call('clipset', { text: input.text });
        return { text: `已把 ${input.text.length} 个字符放进剪贴板（这会替换掉用户原来复制的内容）。` };
      }
      throw new Error('clipboard 要给 op：get 读取、set 写入（配合 text）');
    },
    paste: async input => {
      await refuseRealInputOnly(current().hwnd, '粘贴');
      if (input.x !== undefined || input.y !== undefined) await call('click', { hwnd: current().hwnd, ...onWindow(input.x, input.y), right: false, count: 1 });
      await call('paste', { hwnd: current().hwnd });
      if (input.submit) await call('key', { hwnd: current().hwnd, vk: VK.return, modifiers: [] });
      return after(input.submit ? '已粘贴并回车。' : '已粘贴剪贴板的内容。', undefined, input.quiet === true, input.observe);
    },
    press: async input => {
      await refuseRealInputOnly(current().hwnd, '按键');
      const rawKey = String(input.key ?? '');
      const parsed = desktopKey(rawKey);
      try {
        await call('key', { hwnd: current().hwnd, ...parsed, hold: holdMs(input.hold) });
      } catch (error) {
        const message = errorText(error);
        if (parsed.modifiers.length > 0 && message.includes('MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND')) {
          const hint = backgroundModifierHint(rawKey);
          throw new Error(hint ? `${message}（${hint}）` : message, { cause: error });
        }
        throw error;
      }
      return after(pressed(`按 ${rawKey}`, input.hold), undefined, input.quiet === true, input.observe);
    },
    scroll: async input => {
      await refuseRealInputOnly(current().hwnd, '滚动');
      const step = { up: [NOTCHES, 0], down: [-NOTCHES, 0], left: [0, -NOTCHES], right: [0, NOTCHES] }[String(input.direction)];
      if (!step) throw new Error('direction 只能是 up、down、left 或 right');
      if (!view) throw new Error('还没看过这个窗口：先 desktop shot');
      const at = input.x === undefined && input.y === undefined ? onWindow(view.width / 2, view.height / 2) : onWindow(input.x, input.y);
      await call('scroll', { hwnd: current().hwnd, ...at, up: step[0], right: step[1] });
      return after('已滚动。', undefined, input.quiet === true, input.observe);
    },
    // Progressive zoom: point at a region of the image you were just given (the full shot, or the last zoom frame) and
    // get a sharper crop of it. Coordinates read off the zoom frame are mapped back to the FULL image, which is what
    // click/type take, so zooming never shifts the target. Each frame reports its level and how to convert its pixels.
    zoom: async input => {
      if (!view) throw new Error('还没看过这个窗口：先 desktop shot');
      const full = view, cur = zoomCursor;
      if (input.cell !== undefined && input.cell !== null && input.cell !== '') {
        const target = `window:${current().hwnd}`;
        const resolved = resolveCell(input.cell, lastGrid, target);
        if ((cur ? cur.level : 0) >= MAX_ZOOM_LEVEL) throw new Error(`已经放大到第 ${MAX_ZOOM_LEVEL} 级，再放大会糊；先 desktop shot 重新看整窗，或直接在整图上点。`);
        const part = await zoomRegion(full, resolved.full.x, resolved.full.y, resolved.full.w, resolved.full.h, { grid: '6x6', note: resolved.hint });
        if (zoomCursor) lastGrid = { target, kind: '6x6', frame: { Fx: zoomCursor.Fx, Fy: zoomCursor.Fy, Fw: zoomCursor.Fw, Fh: zoomCursor.Fh, width: zoomCursor.width, height: zoomCursor.height } };
        return part;
      }
      const imgW = cur ? cur.width : full.width, imgH = cur ? cur.height : full.height;
      const fx0 = cur ? cur.Fx : 0, fy0 = cur ? cur.Fy : 0;
      const fw0 = cur ? cur.Fw : full.width, fh0 = cur ? cur.Fh : full.height;
      const level0 = cur ? cur.level : 0;
      const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : NaN);
      const x = num(input.x), y = num(input.y), x2 = num(input.x2), y2 = num(input.y2);
      if ([x, y, x2, y2].some(Number.isNaN)) throw new Error('zoom 要给 x、y、x2、y2（当前这张图上的像素）');
      if (!(x2 > x && y2 > y)) throw new Error('zoom 要给左上角 x、y 和右下角 x2、y2，且 x2 要大于 x、y2 要大于 y');
      if (x < 0 || y < 0 || x2 > imgW || y2 > imgH) throw new Error(`zoom 的区域要在当前这张图里面（${imgW}×${imgH}）`);
      if (level0 >= MAX_ZOOM_LEVEL) throw new Error(`已经放大到第 ${MAX_ZOOM_LEVEL} 级，再放大会糊；先 desktop shot 重新看整窗，或直接在整图上点。`);
      // Current frame pixels → full-image pixels.
      const perX = fw0 / imgW, perY = fh0 / imgH;
      const Fx = fx0 + x * perX, Fy = fy0 + y * perY, Fw = (x2 - x) * perX, Fh = (y2 - y) * perY;
      return zoomRegion(full, Fx, Fy, Fw, Fh);
    },
    // Monitors: geometry, so the agent can reason about multi-screen layouts.
    displays: async () => {
      const data = await call('displays');
      const screens = Array.isArray(data.displays) ? data.displays as Array<Record<string, unknown>> : [];
      if (!screens.length) return { text: '没读到显示器信息。' };
      const lines = screens.map((d, i) => `${d.primary === true ? '主屏' : `第 ${i + 1} 屏`} ${String(d.device ?? '')}：${Number(d.width)}×${Number(d.height)}，左上 (${Number(d.x)},${Number(d.y)})，可用区 ${Number(d.workingWidth)}×${Number(d.workingHeight)} @(${Number(d.workingX)},${Number(d.workingY)})`);
      return { text: `显示器 ${screens.length} 块：\n${lines.join('\n')}` };
    },
    // Registry read (read-only): one value, or the value/subkey names under a key.
    registry: async input => {
      const hive = typeof input.hive === 'string' ? input.hive.trim().toUpperCase() : 'HKCU';
      if (!['HKCU', 'HKLM', 'HKCR', 'HKU'].includes(hive)) throw new Error('registry 的 hive 只能是 HKCU、HKLM、HKCR、HKU');
      const keyPath = typeof input.path === 'string' ? input.path.trim() : '';
      if (!keyPath) throw new Error('registry 要给 path（hive 下面的子键路径，不带 hive 前缀）');
      const valueName = typeof input.name === 'string' ? input.name : '';
      const data = await call('registry', { hive, path: keyPath, name: valueName });
      if (data.found !== true) return { text: `没找到 ${hive}\\${keyPath}${valueName ? ` 的「${valueName}」` : ''}。` };
      if (valueName) return { text: `${hive}\\${keyPath} 的「${valueName}」= ${String(data.value ?? '')}（${String(data.kind ?? '')}）` };
      const values = Array.isArray(data.values) ? data.values.map(String) : [];
      const subkeys = Array.isArray(data.subkeys) ? data.subkeys.map(String) : [];
      return { text: `${hive}\\${keyPath}：${values.length} 个值、${subkeys.length} 个子键。\n值：${values.join('、') || '（无）'}\n子键：${subkeys.join('、') || '（无）'}` };
    },
    // End a process by pid or exact executable name; system-critical processes are refused by the helper.
    prockill: async input => {
      const pid = typeof input.pid === 'number' && Number.isFinite(input.pid) ? Math.trunc(input.pid) : undefined;
      const procName = typeof input.name === 'string' ? input.name.trim() : '';
      if (pid === undefined && !procName) throw new Error('prockill 要给 pid 或 name');
      if (procName && /[*?\[\]]/.test(procName)) throw new Error('prockill 的 name 只能是精确的进程名，不能包含通配符 *、?、[ 或 ]');
      const data = await call('prockill', pid !== undefined ? { pid } : { name: procName });
      if (data.refused === true) throw new Error(`拒绝结束系统关键进程「${String(data.name ?? procName)}」`);
      const killed = Number(data.killed ?? 0);
      if (killed === 0) return { text: `没有正在运行的「${procName || pid}」（没结束任何进程）。` };
      return { text: pid !== undefined ? `已结束进程 ${pid}。` : `已结束 ${killed} 个「${procName}」进程。` };
    },
    // Show the user a notification balloon; the helper spawns a short-lived child so it never blocks.
    notify: async input => {
      const text = typeof input.text === 'string' ? input.text : '';
      if (!text.trim()) throw new Error('notify 要给 text（要弹出的内容）');
      const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : 'AI';
      await call('notify', { text, title });
      return { text: '已在系统托盘弹出通知。' };
    },
    // Wait until a window whose title contains `text` exists (optionally scoped by an app name / exe).
    waitfor: async input => {
      const want = typeof input.text === 'string' ? input.text.trim() : '';
      if (!want) throw new Error('waitfor 要给 text（等它出现在某个窗口标题里）');
      const seconds = Math.max(0.5, Math.min(60, typeof input.seconds === 'number' && Number.isFinite(input.seconds) ? input.seconds : 10));
      const scope = typeof input.app === 'string' && input.app.trim() ? input.app.trim().toLowerCase() : '';
      const needle = want.toLowerCase(), until = Date.now() + seconds * 1000;
      while (Date.now() < until) {
        const { windows } = await list();
        const hit = windows.find(entry => {
          const title = (entry.title ?? '').toLowerCase(), exe = (entry.exe ?? '').toLowerCase();
          return title.includes(needle) && (!scope || title.includes(scope) || exe.includes(scope));
        });
        if (hit) return { text: `等到了：窗口「${hit.title}」出现了。` };
        await pause(300);
      }
      throw new Error(`等了 ${seconds} 秒，没有等到标题含「${want}」的窗口。`);
    },
  };

  /** UIA element rows from a helper `uia` answer (either `{ elements }` or `{ uia: { elements } }`). */
  function uiaRows(raw: unknown): Record<string, unknown>[] {
    const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const nested = data.uia && typeof data.uia === 'object' ? (data.uia as Record<string, unknown>).elements : undefined;
    const list = Array.isArray(nested) ? nested : Array.isArray(data.elements) ? data.elements : [];
    return (list as unknown[]).filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null);
  }
  /** Anchor point from UIA rows: automationId exact → controlType+name → name (all case-insensitive); center when sized. */
  function uiaAnchorPoint(elements: Record<string, unknown>[], anchor: { automationId?: string; controlType?: string; name?: string }): { x: number; y: number } | undefined {
    const norm = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
    const wantedId = norm(anchor.automationId), wantedType = norm(anchor.controlType), wantedName = norm(anchor.name);
    const field = (el: Record<string, unknown>, keys: string[]) => {
      for (const key of keys) if (typeof el[key] === 'string') return norm(el[key]);
      return '';
    };
    const point = (el: Record<string, unknown>) => {
      const x = typeof el.x === 'number' && Number.isFinite(el.x) ? el.x : undefined;
      const y = typeof el.y === 'number' && Number.isFinite(el.y) ? el.y : undefined;
      if (x === undefined || y === undefined) return undefined;
      const w = typeof el.width === 'number' && Number.isFinite(el.width) ? el.width : typeof el.w === 'number' && Number.isFinite(el.w) ? el.w : undefined;
      const h = typeof el.height === 'number' && Number.isFinite(el.height) ? el.height : typeof el.h === 'number' && Number.isFinite(el.h) ? el.h : undefined;
      if (w !== undefined && h !== undefined) return { x: Math.round(x + w / 2), y: Math.round(y + h / 2) };
      return { x: Math.round(x), y: Math.round(y) };
    };
    const pick = (match: (el: Record<string, unknown>) => boolean) => {
      for (const el of elements) if (match(el)) { const at = point(el); if (at) return at; }
      return undefined;
    };
    if (wantedId) {
      const hit = pick(el => field(el, ['automationId']) === wantedId);
      if (hit) return hit;
    }
    if (wantedType && wantedName) {
      const hit = pick(el => field(el, ['controlType', 'role', 'type']) === wantedType && field(el, ['name']) === wantedName);
      if (hit) return hit;
    }
    if (wantedName) {
      const hit = pick(el => field(el, ['name']) === wantedName);
      if (hit) return hit;
    }
    return undefined;
  }
  /** Semantic anchor for the run loop: UIA first on the bound window, then OCR text; undefined when neither finds it. */
  async function locate(anchor: { automationId?: string; controlType?: string; name?: string; text?: string }): Promise<{ x: number; y: number } | undefined> {
    const open = window;
    if (!open) return undefined;
    try {
      const data = await call('uia', { hwnd: open.hwnd, op: 'list', max: 200 });
      const at = uiaAnchorPoint(uiaRows(data), anchor);
      if (at) return at;
    } catch { /* UIA 读不到（超时/管理员窗口等）就退到 OCR */ }
    const text = typeof anchor.text === 'string' ? anchor.text.trim() : '';
    if (!text) return undefined;
    try {
      const page = await ocrCapture();
      const hits = ocrHits(page.lines, text);
      return hits.length ? ocrCenter(hits[0]!) : undefined;
    } catch { return undefined; }
  }
  /** The bound window's live geometry; unbound or gone window is undefined, never a made-up hwnd. */
  async function winState(): Promise<WinState | undefined> {
    const open = window;
    if (!open) return undefined;
    let raw: Record<string, unknown>;
    try { raw = await call('winstate', { hwnd: open.hwnd }); }
    catch { return undefined; }
    const hwnd = typeof raw.hwnd === 'number' && Number.isFinite(raw.hwnd) ? raw.hwnd : 0;
    if (!hwnd) return undefined;
    const number = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
    return {
      hwnd,
      title: typeof raw.title === 'string' ? raw.title : (open.title ?? ''),
      exe: typeof raw.exe === 'string' ? raw.exe : (open.exe ?? ''),
      left: number(raw.left, 0), top: number(raw.top, 0), width: number(raw.width, 0), height: number(raw.height, 0),
    };
  }

  const turns = createTurns<DesktopInput>({
    run, sign, recording, app: () => window?.app, about: () => window ? { exe: window.exe, title: window.title, hwnd: window.hwnd } : undefined,
    ...(deps.lingerMs === undefined ? {} : { lingerMs: deps.lingerMs }),
    ...(deps.keepSign ? { keepSign: deps.keepSign } : {}),
    acted: what => { acted = { what, at: Date.now() }; },
    ...(deps.audit ? { audit: deps.audit } : {}),
  });
  return {
    actions: turns.actions, act: turns.act, recent: turns.recent, halt: turns.halt, release: turns.release, halted: turns.halted,
    /** The window the agent is on, for the per-app policies and the audit window. */
    about: () => window ? { app: window.app, exe: window.exe, title: window.title } : undefined,
    /** Every window on the desktop, as the user's policies may name one by its executable. */
    windows: async () => (await list()).windows,
    /** Snapshot of the user's foreground environment (foreground/focus/cursor/clipboard/IME/display/audio) without changing it. */
    environment: async () => await call('envstate'),
    /** Best-effort restore of an environment snapshot after an L3 foreground action. */
    restoreEnvironment: async (state: Record<string, unknown>) => await call('restorestate', { state }),
    /** Close the windows this task opened, keep the ones that were there first, and say what happened. */
    endTask: (): Promise<string> => endTask(),
    /** 语义锚点（UIA 优先、OCR 文字回退）：给运行循环按控件/文字找屏幕上的点。 */
    locate,
    /** 绑定窗口的实时几何（winstate）；没有绑定窗口或窗口失效时 undefined。 */
    winState,
    /** When the switch goes off: nothing the agent opened stays "current" for a later turn, and what the agent recorded is deleted. */
    reset(): void { window = undefined; view = undefined; known = undefined; acted = undefined; lastHash = undefined; lastUia = undefined; expectChange = false; baseline = undefined; openedThisTask.clear(); zoomCursor = undefined; lastMarks = undefined; lastGrid = undefined; windowMonitor = undefined; recording.clear(); turns.reset(); },
  };
}
export interface DesktopInput {
  action: string; app?: string; x?: number; y?: number; x2?: number; y2?: number; text?: string; submit?: boolean; key?: string; direction?: string; double?: boolean; right?: boolean;
  /** For `open`: a web address to hand to the browser (ShellExecute), for pages a background window cannot type into. */
  url?: string;
  /** For `open`: an executable to launch, waiting for its window (an app whose name the software table does not know). */
  path?: string;
  /** For `open`: a document opened with its default program, waiting for the window. */
  file?: string;
  /** For `type`: true streams the characters one at a time, false posts them all at once. */
  stream?: boolean;
  /** For `click`, `drag` and `press`: seconds to keep the button or the key down (a long press, or walking in a game). */
  hold?: number;
  /** For `record`: how long, and how far apart the frames are. For `review`: a stretch of the recording, or one moment of it. */
  seconds?: number; every?: number; from?: number; to?: number; at?: number; pause?: boolean;
  /** For `uia`: list the window's own controls, or one of invoke/setValue/select/toggle/expand/collapse/scrollIntoView. For `clipboard`: get or set. */
  op?: string;
  /** For `uia` actions: the ref uia list handed back, like 3/0/2. */
  ref?: string;
  /** For `uia setValue`: what to write into the control (a string, possibly empty). */
  value?: string;
  /** For `uia list`: how many controls to list (default 120, at most 500). */
  max?: number;
  /** 给 `shot`：只返回 OCR 纯文本布局，不附图。 */
  ocr?: boolean;
  /** 给 `click_text`：点第几个匹配（从 1 起，默认 1）。 */
  match?: number;
  /** 仅 shot：叠加层 none（默认）｜som（可交互控件与 OCR 文字编号标注）｜grid（字母-数字网格）。 */
  overlay?: string;
  /** 仅 shot overlay=grid：网格规格 12x8（默认）或 8x6。 */
  grid?: string;
  /** 仅 click：点上一次 som 标注里的编号（1..N），代替 x、y。 */
  mark?: number;
  /** 仅 zoom：按上一次 grid 叠加的格子名（如 D4）放大该格。 */
  cell?: string;
  /** 仅 screen：选显示器 primary｜all｜显示器编号。 */
  monitor?: string | number;
  /** For an action: skip the after-shot (and settle wait) for a burst of sure steps; take one desktop shot at the end. */
  quiet?: boolean;
  /** Observation mode hint (`none` skips waiting/shots; `delta`/`crop`/`full` select verbosity). Defaults to existing shot behavior. */
  observe?: 'none' | 'delta' | 'crop' | 'full';
  /** For `uia`: also attach a picture (default is text-only). */
  shot?: boolean;
  /** For `registry`: the hive (default HKCU) and the value name; `path` (above) is the subkey. For `prockill`: `pid` or `name`. */
  hive?: string; name?: string; pid?: number;
  /** For `notify`: the balloon title (defaults to the assistant's name). */
  title?: string;
  /** 为什么做这一步：原样写进审计，用户看得见 agent 每一步的打算。 */
  reason?: string;
}
