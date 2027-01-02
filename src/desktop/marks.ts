// src/desktop/marks.ts
// Pure helpers for v0.9 visual grounding: Set-of-Mark merging (UIA controls + WinRT OCR text
// blocks), numbering in reading order, and letter-number grid cell math. No I/O, no helpers, no
// runtime dependencies: the desktop and screen layers feed data in and draw exactly what this returns.

/** A rectangle in full-screenshot image pixels (the picture the agent is looking at). */
export interface Rect { x: number; y: number; w: number; h: number }
/** One candidate before numbering: what it is, its label, and its box in image pixels. */
export interface MarkInput { type: string; label: string; rect: Rect }
/** One numbered mark the agent can click with desktop(click, mark: <id>). */
export interface Mark extends Rect { id: number; type: string; label: string }
/** What the helper draws on the picture: ids and boxes in that picture's own pixels. */
export interface DrawnMark { id: number; x: number; y: number; w: number; h: number; label: string }

export const MAX_MARKS = 80;
/** Boxes overlapping more than this are the same thing seen twice (UIA wins over OCR). */
export const IOU_DEDUPE = 0.6;

const finite = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const clean = (value: string): string => value.replace(/\s+/g, ' ').trim();
const labelOf = (value: unknown, limit = 30): string => {
  const text = typeof value === 'string' ? clean(value) : '';
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};

/** Intersection over union of two boxes; 0 when they do not touch or either is empty. */
export function iou(a: Rect, b: Rect): number {
  if (!(a.w > 0 && a.h > 0 && b.w > 0 && b.h > 0)) return 0;
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/** Clip a box to the picture and drop boxes that leave it; tiny/empty ones are not marks. */
export function clipRect(rect: Rect, width: number, height: number): Rect | undefined {
  const x0 = Math.max(0, Math.min(width, rect.x));
  const y0 = Math.max(0, Math.min(height, rect.y));
  const x1 = Math.max(0, Math.min(width, rect.x + rect.w));
  const y1 = Math.max(0, Math.min(height, rect.y + rect.h));
  const w = x1 - x0, h = y1 - y0;
  if (!(w >= 2 && h >= 2)) return undefined;
  return { x: x0, y: y0, w, h };
}

/** UIA controls worth marking: visible, enabled, on-picture and offering an action. */
export function uiaMarks(raw: unknown, map: (rect: Rect) => Rect, width: number, height: number): MarkInput[] {
  const payload = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const elements = Array.isArray(payload.elements) ? payload.elements as Record<string, unknown>[] : [];
  const out: MarkInput[] = [];
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    if (el.enabled === false || el.offscreen === true || el.hasBounds === false) continue;
    const patterns = Array.isArray(el.patterns) ? el.patterns.filter(p => typeof p === 'string') : [];
    if (!patterns.length) continue;
    const raw: Rect = { x: finite(el.x), y: finite(el.y), w: finite(el.width), h: finite(el.height) };
    if (!(raw.w > 0 && raw.h > 0)) continue;
    const rect = clipRect(map(raw), width, height);
    if (!rect) continue;
    const role = typeof el.role === 'string' && el.role.trim() ? clean(el.role) : 'control';
    const name = labelOf(el.name) || labelOf(el.automationId) || role;
    out.push({ type: role, label: name, rect });
  }
  return out;
}

/** OCR line blocks, scaled from the OCR page's pixels to the picture's pixels. */
export function ocrMarks(lines: readonly { text?: string; x?: number; y?: number; w?: number; h?: number }[], pageWidth: number, pageHeight: number, width: number, height: number): MarkInput[] {
  const sx = pageWidth > 0 ? width / pageWidth : 1, sy = pageHeight > 0 ? height / pageHeight : 1;
  const out: MarkInput[] = [];
  for (const line of lines) {
    const text = labelOf(line.text);
    if (!text) continue;
    const rect = clipRect({ x: finite(line.x) * sx, y: finite(line.y) * sy, w: finite(line.w) * sx, h: finite(line.h) * sy }, width, height);
    if (!rect) continue;
    out.push({ type: 'text', label: text, rect });
  }
  return out;
}

/** Reading order: top to bottom, and left to right for boxes sharing a row. */
export function readingOrder(a: Rect, b: Rect): number {
  const ay = a.y + a.h / 2, by = b.y + b.h / 2;
  const row = Math.max(4, Math.min(a.h, b.h) / 2);
  if (Math.abs(ay - by) > row) return ay - by;
  return a.x - b.x || a.y - b.y;
}

function keepUnique(candidates: MarkInput[], kept: MarkInput[]): void {
  for (const candidate of candidates) {
    const hit = kept.findIndex(other => iou(other.rect, candidate.rect) > IOU_DEDUPE);
    // Same box twice (a nested UIA text and its button, or a repeated OCR line): keep the one seen first
    // (UIA is processed before OCR, so UIA always wins over an overlapping OCR block).
    if (hit < 0) kept.push(candidate);
  }
}

/** Merge UIA controls and OCR text blocks, dedupe by IoU > 0.6 (UIA wins), number 1..N in reading order. */
export function mergeMarks(uia: MarkInput[], ocr: MarkInput[], limit = MAX_MARKS): Mark[] {
  const kept: MarkInput[] = [];
  keepUnique(uia, kept);
  keepUnique(ocr, kept);
  return [...kept].sort((a, b) => readingOrder(a.rect, b.rect)).slice(0, limit).map((entry, index) => ({
    id: index + 1, type: entry.type, label: entry.label, ...entry.rect,
  }));
}

/** What the helper is given to draw boxes and numbered tags on the picture. */
export function drawnMarks(marks: readonly Mark[]): DrawnMark[] {
  return marks.map(mark => ({ id: mark.id, x: mark.x, y: mark.y, w: mark.w, h: mark.h, label: `[${mark.id}]` }));
}

export function markCenter(mark: Pick<Mark, 'x' | 'y' | 'w' | 'h'>): { x: number; y: number } {
  return { x: Math.round(mark.x + mark.w / 2), y: Math.round(mark.y + mark.h / 2) };
}

/** The compact index the agent reads: one line per mark, with the box centre in picture pixels. */
export function formatMarkIndex(marks: readonly Mark[]): string {
  if (!marks.length) return '（画面里没有可标注的控件或文字）';
  return marks.map(mark => {
    const center = markCenter(mark);
    return `[${mark.id}] ${mark.type} ${mark.label} (${center.x},${center.y})`;
  }).join('\n');
}

export type GridKind = '12x8' | '8x6' | '6x6';
/** Columns and rows of each grid, as the helper draws them (6x6 is the lowercase subgrid inside a cell). */
export const GRIDS: Record<GridKind, { cols: number; rows: number; letters: string }> = {
  '12x8': { cols: 12, rows: 8, letters: 'ABCDEFGHIJKL' },
  '8x6': { cols: 8, rows: 6, letters: 'ABCDEFGH' },
  '6x6': { cols: 6, rows: 6, letters: 'abcdef' },
};

/** A grid overlay valid on a full shot (6x6 only appears inside a zoomed cell). */
export const parseOverlay = (value: unknown): 'none' | 'som' | 'grid' => {
  if (value === undefined || value === null || value === '') return 'none';
  if (value === 'none' || value === 'som' || value === 'grid') return value;
  throw new Error('overlay 只能是 none、som 或 grid');
};
export const parseGrid = (value: unknown): '12x8' | '8x6' => {
  if (value === undefined || value === null || value === '') return '12x8';
  if (value === '12x8' || value === '8x6') return value;
  throw new Error('grid 只能是 12x8 或 8x6');
};

/** A parsed cell reference such as D4; col is 0-based, row is 1-based as printed. */
export interface CellRef { cell: string; col: number; row: number; }
export function parseCell(value: unknown, kind: GridKind): CellRef {
  if (typeof value !== 'string') throw new Error('cell 要给格子名，比如 "D4"（字母列 + 数字行）');
  const text = value.trim();
  const spec = GRIDS[kind];
  const match = /^([A-Za-z])([1-9][0-9]?)$/.exec(text);
  if (!match) throw new Error(`cell 要给格子名，比如 "D4"（字母列 + 数字行）；收到的是「${text}」`);
  const letters = spec.letters;
  const raw = match[1]!;
  const letter = kind === '6x6' ? raw.toLowerCase() : raw.toUpperCase();
  const col = letters.indexOf(letter);
  const row = Number(match[2]);
  if (col < 0 || col >= spec.cols) throw new Error(`cell 的列要在 ${letters[0]}–${letters[spec.cols - 1]} 之间（${kind} 网格共 ${spec.cols} 列）；收到的是「${text}」`);
  if (row < 1 || row > spec.rows) throw new Error(`cell 的行要在 1–${spec.rows} 之间（${kind} 网格共 ${spec.rows} 行）；收到的是「${text}」`);
  return { cell: `${letter}${row}`, col, row };
}

/** The cell's box in the picture the grid was drawn on, matching the helper's grid lines. */
export function cellRect(ref: CellRef, kind: GridKind, width: number, height: number): Rect {
  const spec = GRIDS[kind];
  const x0 = Math.round((ref.col / spec.cols) * width), x1 = Math.round(((ref.col + 1) / spec.cols) * width);
  const y0 = Math.round(((ref.row - 1) / spec.rows) * height), y1 = Math.round((ref.row / spec.rows) * height);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The frame a grid was drawn on: its region in full-image pixels plus that frame's own pixel size. */
export interface GridFrame { Fx: number; Fy: number; Fw: number; Fh: number; width: number; height: number; }
export interface GridState { target: string; kind: GridKind; frame: GridFrame; }

/** Map a rectangle measured on the grid's frame back to full-image pixels. */
export function frameToFull(frame: GridFrame, rect: Rect): Rect {
  const perX = frame.Fw / frame.width, perY = frame.Fh / frame.height;
  return { x: frame.Fx + rect.x * perX, y: frame.Fy + rect.y * perY, w: rect.w * perX, h: rect.h * perY };
}

/** Resolve cell input against the recorded grid, returning the cell's region in full-image pixels. */
export function resolveCell(input: unknown, state: GridState | undefined, target: string): { ref: CellRef; kind: GridKind; full: Rect; hint: string } {
  if (!state) throw new Error('还没叠过网格：先 desktop shot overlay:"grid"（可加 grid:"12x8" 或 "8x6"）再 zoom cell');
  if (state.target !== target) throw new Error('上次网格不是当前画面的：先 desktop shot overlay:"grid" 重新叠网格再 zoom cell');
  const ref = parseCell(input, state.kind);
  const rect = cellRect(ref, state.kind, state.frame.width, state.frame.height);
  if (!(rect.w > 0 && rect.h > 0)) throw new Error(`格子 ${ref.cell} 在 ${state.frame.width}×${state.frame.height} 的图上没有面积，网格太密；换更小的网格或先放大`);
  const full = frameToFull(state.frame, rect);
  const next = GRIDS['6x6'];
  const hint = `按格放大：${ref.cell}（${state.kind} 网格第 ${ref.col + 1} 列、第 ${ref.row} 行）。局部图上的细分网格是 ${next.letters[0]}–${next.letters[next.cols - 1]} 列 × 1–${next.rows} 行，可再用 desktop(zoom, cell: "b3") 按子格放大，或按上面的换算公式用整图坐标点击。`;
  return { ref, kind: state.kind, full, hint };
}

/** Prompt appended after a grid overlay shot, telling the agent what the letters mean and how to zoom. */
export function formatGridHint(kind: '12x8' | '8x6'): string {
  const spec = GRIDS[kind];
  return `图上叠了 ${kind} 网格：列 ${spec.letters[0]}–${spec.letters[spec.cols - 1]}，行 1–${spec.rows}。要放大哪一格就用 desktop(zoom, cell: "D4")（字母列 + 数字行）；放大后会叠 a–f × 1–6 的细分网格。`;
}

/** A monitor as the helper's `monitors` op reports it (physical pixels on the virtual desktop). */
export interface MonitorInfo { id: number; deviceName: string; primary: boolean; x: number; y: number; w: number; h: number; dpiX: number; dpiY: number; scale: number; }
export interface MonitorsAnswer { monitors: MonitorInfo[]; primary: number; virtual: { x: number; y: number; w: number; h: number }; }

/** Read the helper's monitor topology defensively; undefined when it is missing or empty. */
export function parseMonitors(raw: unknown): MonitorsAnswer | undefined {
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const list = Array.isArray(data.monitors) ? data.monitors as Record<string, unknown>[] : [];
  const monitors: MonitorInfo[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const n = (key: string, fallback = 0) => (typeof entry[key] === 'number' && Number.isFinite(entry[key]) ? entry[key] as number : fallback);
    const id = n('id');
    if (!(id > 0) || !(n('w') > 0) || !(n('h') > 0)) continue;
    const scale = n('scale', n('dpiX', 96) / 96);
    monitors.push({
      id, deviceName: typeof entry.deviceName === 'string' ? entry.deviceName : '', primary: entry.primary === true,
      x: n('x'), y: n('y'), w: n('w'), h: n('h'), dpiX: n('dpiX', 96), dpiY: n('dpiY', 96), scale: scale > 0 ? scale : 1,
    });
  }
  if (!monitors.length) return undefined;
  const v = data.virtual && typeof data.virtual === 'object' ? data.virtual as Record<string, unknown> : {};
  const vn = (key: string) => (typeof v[key] === 'number' && Number.isFinite(v[key]) ? v[key] as number : 0);
  const virtual = { x: vn('x'), y: vn('y'), w: vn('w'), h: vn('h') };
  const primary = monitors.find(m => m.primary)?.id ?? (typeof data.primary === 'number' && data.primary > 0 ? data.primary : monitors[0]!.id);
  return { monitors, primary, virtual };
}

/** What the agent reads about one monitor: id, device, resolution, origin and DPI scale. */
export function formatMonitor(monitor: MonitorInfo): string {
  const flag = monitor.primary ? '，主屏' : '';
  const device = monitor.deviceName ? ` ${monitor.deviceName}` : '';
  return `显示器 #${monitor.id}${flag}${device}：${monitor.w}×${monitor.h}，左上 (${monitor.x},${monitor.y})，scale ${monitor.scale}`;
}

export function formatVirtual(virtual: { x: number; y: number; w: number; h: number }): string {
  return `virtualOrigin (${virtual.x},${virtual.y})，虚拟桌面 ${virtual.w}×${virtual.h}`;
}

/** The monitor a window mostly sits on: largest overlap, then the primary. */
export function monitorForRect(answer: MonitorsAnswer, rect: Rect): MonitorInfo {
  let best: MonitorInfo | undefined, bestArea = 0;
  for (const monitor of answer.monitors) {
    const ix = Math.max(0, Math.min(rect.x + rect.w, monitor.x + monitor.w) - Math.max(rect.x, monitor.x));
    const iy = Math.max(0, Math.min(rect.y + rect.h, monitor.y + monitor.h) - Math.max(rect.y, monitor.y));
    const overlap = ix * iy;
    if (overlap > bestArea) { best = monitor; bestArea = overlap; }
  }
  return best ?? answer.monitors.find(m => m.primary) ?? answer.monitors[0]!;
}

/** User-facing monitor selection: primary | all | monitor id. */
export type MonitorSpec = 'primary' | 'all' | number;
export function parseMonitorSpec(value: unknown): MonitorSpec | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value > 0) return value;
    throw new Error('monitor 只能是 primary、all 或显示器编号（正整数，如 2）');
  }
  if (typeof value === 'string') {
    const text = value.trim();
    const lower = text.toLowerCase();
    if (lower === 'primary' || lower === 'all') return lower;
    if (/^[1-9][0-9]*$/.test(text)) return Number(text);
    throw new Error('monitor 只能是 primary、all 或显示器编号（正整数，如 "2"）');
  }
  throw new Error('monitor 只能是 primary、all 或显示器编号（正整数，如 2）');
}

/** Resolve monitor selection to the helper argument and a stable target key for marks/grid. */
export function resolveMonitor(answer: MonitorsAnswer | undefined, spec: MonitorSpec | undefined): { key: string; helperArg: string | undefined; monitor?: MonitorInfo } {
  if (spec === undefined) return { key: 'all', helperArg: undefined, monitor: answer?.monitors.find(m => m.primary) };
  if (spec === 'all') return { key: 'all', helperArg: 'all' };
  if (spec === 'primary') {
    const monitor = answer ? answer.monitors.find(m => m.primary) ?? answer.monitors.find(m => m.id === answer.primary) : undefined;
    return monitor ? { key: `monitor:${monitor.id}`, helperArg: String(monitor.id), monitor } : { key: 'primary', helperArg: 'primary' };
  }
  const monitor = answer?.monitors.find(m => m.id === spec);
  if (answer && !monitor) throw new Error(`没有编号为 ${spec} 的显示器（现有：${answer.monitors.map(m => m.id).join('、')}）`);
  return { key: `monitor:${spec}`, helperArg: String(spec), ...(monitor ? { monitor } : {}) };
}

/** Prompt appended after a som overlay shot, telling the agent how to click a numbered mark. */
export function formatSomHint(count: number): string {
  return count > 0
    ? `图上的编号和边框是这次标注的可交互控件/文字，编号 1..${count}；直接点编号用 desktop(click, mark: <id>)，或按索引里的像素坐标点击。`
    : '这次没有标注到可交互控件或文字（画面可能是自绘/游戏界面）；可改用 desktop shot overlay:"grid" 叠网格后 zoom cell 放大。';
}
