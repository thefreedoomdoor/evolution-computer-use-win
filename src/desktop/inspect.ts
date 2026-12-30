// src/desktop/inspect.ts
// inspect_window: classify a window and say which path to use — accessibility text (uia), pixels (screenshot), or the
// agent's own browser (CDP). It is read-only and cheap (a few hundred tokens), so the model does not blind-screenshot an
// app whose controls it can read, nor waste a uia list on a browser shell (which only exposes tabs/menus).
import type { Listed } from './desktop.ts';
import type { Perception } from '../policies.ts';

/** Executable names that are browser engines: their page content never shows up in the window's own tree. */
const BROWSERS = new Set([
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe', 'arc.exe',
  'chromium.exe', 'iexplore.exe', 'thorium.exe', 'waterfox.exe', 'librewolf.exe', 'zen.exe',
]);
/** Window classes that are game/GPU-rendered surfaces: no usable accessibility tree. */
const GAME_CLASSES = [
  'unitywndclass', 'unrealwindow', 'sdl_app', 'glfw', 'waapplication window', 'valve001', 'cryengine',
  'launchunrealuesandbox', 'godot', 'gamewindow', 'd3d', 'dx11', 'ogl', 'opengl', 'riotwindowclass', 'unityeditor',
];
/** Window classes that drop posted input (same list as desktop.ts's REAL_INPUT_ONLY). */
const REAL_INPUT_ONLY: [RegExp, string][] = [
  [/^(?:SunAwt|java)/i, 'Java/AWT/Swing'],
  [/^Tk(?:TopLevel|Child)?$/i, 'Tk'],
  [/^Chrome_WidgetWin_/i, 'Chromium/Electron/Edge'],
  [/^WailsWebviewWindow$/i, 'WebView2（Wails/Go 等）'],
  [/^Qt\d*QWindow/i, 'Qt'],
  [/^GlassWndClass$/i, 'JavaFX'],
];

export type WindowKind = 'browser' | 'game' | 'accessible' | 'no-tree';

/** Classify from the few facts the helper can give: executable, window class, and whether uia returned any controls. */
export function classifyWindow(exe: string | undefined, className: string | undefined, elementCount: number): WindowKind {
  if (BROWSERS.has((exe ?? '').toLowerCase())) return 'browser';
  const cls = (className ?? '').toLowerCase();
  if (GAME_CLASSES.some(name => cls.includes(name))) return 'game';
  return elementCount > 0 ? 'accessible' : 'no-tree';
}

/** The windows the caller can enumerate, and how to ask the helper two questions. */
export interface InspectIO {
  windows(): Promise<Listed[]>;
  call(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The bound window, when the mode has one (background). */
  current?(): { hwnd: number; app: string } | undefined;
  /** The per-app perception a policy asks for, so the advice can point at it. */
  perception?(entry: Listed): Perception | undefined;
  /** 当前桌面模式；缺省当 background 看。 */
  mode?(): string | undefined;
  /** 已知这个窗口属于管理员权限程序时，direct inspection talks about session instead of foreground. */
  elevated?(entry: Listed): boolean;
  /** 可选：这个窗口的 OCR 可用性与文字布局（no-tree/game/browser 才会被问）。 */
  ocr?(): Promise<{ available: boolean; code?: string; language?: string; lines?: string[] }>;
}

/** The windows the agent named: exact title, then executable (with or without .exe), then a title that starts with it. */
export function namedWindows(windows: Listed[], name: string): Listed[] {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return [];
  const exact = windows.filter(entry => entry.title.toLowerCase() === wanted);
  if (exact.length) return exact;
  const byExe = windows.filter(entry => {
    const exe = entry.exe.toLowerCase();
    return exe === wanted || exe === `${wanted}.exe` || exe.replace(/\.exe$/, '') === wanted;
  });
  if (byExe.length) return byExe;
  return windows.filter(entry => entry.title.toLowerCase().startsWith(wanted));
}

/** Pick the window to inspect: the one named, else the bound one, else the largest top-level window. */
function chooseWindow(windows: Listed[], name: string | undefined, current: { hwnd: number } | undefined): Listed {
  if (name?.trim()) {
    const mine = namedWindows(windows, name);
    const chosen = mine.find(entry => !entry.owner) ?? mine[0];
    if (!chosen) throw new Error(`找不到叫「${name.trim()}」的窗口：先 desktop open 它，或 desktop open 看现在开着哪些窗口`);
    return chosen;
  }
  if (current) {
    const bound = windows.find(entry => entry.hwnd === current.hwnd);
    if (bound) return bound;
  }
  const top = windows.filter(entry => !entry.owner && entry.width > 0 && entry.height > 0)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!top) throw new Error('还没有可检查的窗口：先 desktop open 一个程序，或用 app 指定一个窗口名');
  return top;
}

/**
 * Inspect a window and hand back one short paragraph: what it is, how to read it, and a sample of its controls.
 * Never throws for a missing tree or a failed uia call — that is itself the answer (use screenshots).
 */
export async function inspectWindow(input: { app?: string; elevated?: boolean; mode?: string }, io: InspectIO): Promise<string> {
  const windows = await io.windows();
  const entry = chooseWindow(windows, input.app, io.current?.());
  let className = '';
  try { const answer = await io.call('class', { hwnd: entry.hwnd }); if (typeof answer.className === 'string') className = answer.className; } catch { /* class is optional */ }
  let elements: Record<string, unknown>[] = [];
  let uiaFailed = false;
  let uiaElevated = false;
  try {
    const raw = await io.call('uia', { hwnd: entry.hwnd, op: 'list', max: 12 });
    const nested = raw.uia && typeof raw.uia === 'object' ? (raw.uia as Record<string, unknown>).elements : undefined;
    const found = Array.isArray(nested) ? nested : Array.isArray(raw.elements) ? raw.elements : undefined;
    if (found) elements = found as Record<string, unknown>[];
  } catch (error) {
    uiaFailed = true;
    if (error instanceof Error && /ELEVATED|管理员权限/.test(error.message)) uiaElevated = true;
  }
  const kind = classifyWindow(entry.exe, className, elements.length);
  const title = entry.title.trim() || entry.exe || `窗口 ${entry.hwnd}`;
  const head = `窗口「${title}」（exe=${entry.exe || '?'}，class=${className || '?'}）`;
  const mode = input.mode ?? io.mode?.() ?? 'background';
  const realInput = REAL_INPUT_ONLY.find(([pattern]) => pattern.test(className))?.[1];
  const elevated = input.elevated === true || uiaElevated || entry.elevated === true || io.elevated?.(entry) === true;
  const blocked = elevated || realInput !== undefined;
  const whyBlocked = [elevated ? '管理员权限程序（elevated）' : '', realInput ? `REAL_INPUT_ONLY（${realInput}）` : ''].filter(Boolean).join('、');
  const route = (why: string) => mode === 'session'
    ? '\n现在是 session 模式：子会话里直接用 shot/click/type/press（子会话内 SendInput）操作，可配 batch 批量。'
    : mode === 'foreground'
      ? '\n现在是前台模式：用整个屏幕的 shot/click/type/press 操作。'
      : `\n后台模式打不通这个窗口（${why}）：优先请用户同意切到 session 模式：desktop_mode(mode="session", confirm=true) 或把该应用策略设为 “session”（不占主桌面键鼠，适合新开/无状态任务）；只有任务依赖主桌面已开的窗口、或子会话不可用时，才请用户同意切到前台模式。`;
  let body: string;
  if (kind === 'browser') {
    body = `${head}：这是浏览器。网页内容用 agent 自己的 page_*（CDP）——page_open/page_read/page_click…；不要对它 uia list（只列得出标签和菜单外壳）。只有要操作「用户已开的那个页面」时才谈前台。`;
  } else if (kind === 'game') {
    body = `${head}：像游戏/自绘界面（class 命中游戏框架），没有可读控件。按截图 + click/key/type/scroll 操作。${route('游戏/自绘界面，后台投递打不通')}`;
  } else if (kind === 'accessible') {
    const sample = elements.slice(0, 4).map(el => `${String(el.ref ?? '')} ${String(el.role ?? '')} "${String(el.name ?? '')}"`).join('；');
    body = `${head}：可访问程序，读到 ${elements.length} 个控件。先用 desktop action=uia op=list 读控件、按 ref 操作（文字，不附图）；截图只在看视觉或缺控件时用。示例：${sample}`;
    if (blocked) body += route(whyBlocked);
  } else {
    const why = uiaFailed ? 'UIA 读取失败或超时' : '没有可列出的控件';
    body = `${head}：${why}——只能截图：desktop action=shot 后按像素 click/key/type/scroll。${route(whyBlocked || why)}`;
  }
  const perception = io.perception?.(entry);
  let advice = body;
  if (perception) {
    const label = perception === 'uia' ? '无障碍文字（uia）' : perception === 'browser' ? '你自己的网页浏览器（CDP）' : '截图';
    advice = `${body}\n按你的应用策略，这个程序该用 ${label}。`;
  }
  // 没有控件树（或只有浏览器外壳）的窗口：OCR 能用就指路，不能用就如实说，不改变没有提供 ocr 时的文案。
  if (kind !== 'accessible' && io.ocr) {
    try {
      const ocr = await io.ocr();
      if (ocr.available === true) {
        const rows = (Array.isArray(ocr.lines) ? ocr.lines : []).filter(line => typeof line === 'string' && line.trim()).slice(0, 8);
        const language = ocr.language || '?';
        advice += `\nOCR 可用（desktop action=locate_text / click_text，语言 ${language}）：${rows.length ? `\n${rows.join('\n')}` : ''}`;
      } else {
        advice += `\nOCR 不可用：${ocr.code || 'OCR_UNAVAILABLE'}`;
      }
    } catch {
      advice += '\nOCR 不可用：OCR_UNAVAILABLE';
    }
  }
  return advice;
}
