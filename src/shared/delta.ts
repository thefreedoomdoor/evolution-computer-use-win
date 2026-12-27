// src/shared/delta.ts
// Semantic state diff for DOM (@ref controls) and Windows UIA trees.
// Produces compact, stable, KV-cache-friendly text describing only what changed since the previous observation.

export interface ControlNode {
  ref: string | number;
  role: string;
  name: string;
  value?: string;
  view?: boolean;
}

export interface ControlChange {
  ref: string | number;
  role: string;
  name: string;
  from: string;
  to: string;
}

export interface ControlDiff {
  added: ControlNode[];
  changed: ControlChange[];
  removed: ControlNode[];
  unchanged: number;
}

const DEFAULT_MAX_LINES = 40;
const DEFAULT_MAX_TEXT = 1200;

function controlKey(node: ControlNode): string {
  return String(node.ref);
}

function summarizeValue(node: ControlNode): string {
  const view = node.view === false ? '[屏外]' : '';
  return `${node.value ?? ''}${view}`;
}

/**
 * Computes added, changed, and removed controls between two snapshots keyed by stable `ref`.
 * Output order is deterministic (sorted by key) to maximize prompt/KV cache stability across runs.
 */
export function diffControls(prev: readonly ControlNode[], next: readonly ControlNode[]): ControlDiff {
  const before = new Map<string, ControlNode>();
  for (const node of prev) before.set(controlKey(node), node);

  const after = new Map<string, ControlNode>();
  for (const node of next) after.set(controlKey(node), node);

  const added: ControlNode[] = [];
  const changed: ControlChange[] = [];
  const removed: ControlNode[] = [];
  let unchanged = 0;

  for (const [key, node] of after) {
    const old = before.get(key);
    if (!old) {
      added.push(node);
      continue;
    }
    const fromVal = summarizeValue(old);
    const toVal = summarizeValue(node);
    if (old.role !== node.role || old.name !== node.name || fromVal !== toVal) {
      changed.push({
        ref: node.ref,
        role: node.role,
        name: node.name,
        from: old.name !== node.name ? `${old.role} ${old.name} ${fromVal}`.trim() : fromVal,
        to: old.name !== node.name ? `${node.role} ${node.name} ${toVal}`.trim() : toVal,
      });
    } else {
      unchanged += 1;
    }
  }

  for (const [key, old] of before) {
    if (!after.has(key)) removed.push(old);
  }

  const byRef = (a: { ref: string | number }, b: { ref: string | number }) =>
    String(a.ref).localeCompare(String(b.ref), 'en', { numeric: true });

  added.sort(byRef);
  changed.sort(byRef);
  removed.sort(byRef);

  return { added, changed, removed, unchanged };
}

export interface FormatDeltaOptions {
  maxLines?: number;
  maxText?: number;
  titleChanged?: { from: string; to: string };
}

function cut(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

/**
 * Formats a `ControlDiff` into compact lines (`+ / ~ / -`) suitable for returning to an LLM without full screenshots.
 */
export function formatControlDelta(header: string, diff: ControlDiff, options: FormatDeltaOptions = {}): string {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxText = options.maxText ?? DEFAULT_MAX_TEXT;
  const lines: string[] = [header];

  if (options.titleChanged && options.titleChanged.from !== options.titleChanged.to) {
    lines.push(`@ 标题/位置：${options.titleChanged.from} -> ${options.titleChanged.to}`);
  }

  const totalChanges = diff.added.length + diff.changed.length + diff.removed.length;
  if (totalChanges === 0) {
    lines.push(`（无控件变化；未变 ${diff.unchanged}）`);
    return cut(lines.join('\n'), maxText);
  }

  const entries: string[] = [];
  for (const node of diff.added) {
    const val = node.value ? ` = ${cut(node.value, 60)}` : '';
    const off = node.view === false ? '（屏外）' : '';
    entries.push(`+ [${node.ref}] ${node.role} ${node.name}${val}${off}`.trimEnd());
  }
  for (const item of diff.changed) {
    entries.push(`~ [${item.ref}] ${item.role} ${item.name}: ${cut(item.from, 40)} -> ${cut(item.to, 40)}`.trimEnd());
  }
  for (const node of diff.removed) {
    entries.push(`- [${node.ref}] ${node.role} ${node.name}`.trimEnd());
  }

  const shown = entries.slice(0, maxLines);
  lines.push(...shown);
  if (entries.length > maxLines) {
    lines.push(`（另有 ${entries.length - maxLines} 条变化已省略）`);
  }
  lines.push(`（+${diff.added.length} / ~${diff.changed.length} / -${diff.removed.length} / 未变 ${diff.unchanged}）`);
  return cut(lines.join('\n'), maxText);
}

/**
 * Parses `uia list` formatted lines (`ref role "name" ...`) into `ControlNode[]` for delta diffing.
 */
export function parseUiaElements(raw: unknown): ControlNode[] {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const nested = data.uia && typeof data.uia === 'object' ? (data.uia as Record<string, unknown>) : {};
  const list = Array.isArray(data.elements)
    ? data.elements
    : Array.isArray(nested.elements)
      ? nested.elements
      : [];
  const out: ControlNode[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const ref = typeof row.ref === 'string' || typeof row.ref === 'number' ? row.ref : '';
    if (ref === '') continue;
    out.push({
      ref,
      role: typeof row.role === 'string' ? row.role : typeof row.type === 'string' ? row.type : 'control',
      name: typeof row.name === 'string' ? row.name : '',
      ...(typeof row.value === 'string' ? { value: row.value } : {}),
    });
  }
  return out;
}
