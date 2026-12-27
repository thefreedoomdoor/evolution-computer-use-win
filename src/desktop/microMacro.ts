// src/desktop/microMacro.ts
// Safe, composable local micro-macros for the v0.6 fast loop.
// Compiles high-frequency deterministic UI patterns into batch steps with zero LLM round-trips.
// Safety invariant: micro-macros are strictly non-outward — irreversible actions must never be baked in.

import type { DesktopInput } from './desktop.ts';

export interface MicroMacroStep extends DesktopInput {
  optional?: boolean;
  outward?: boolean;
}

export interface MicroMacroSpec {
  id: string;
  description: string;
  requiredParams: string[];
  compile(params: Record<string, string | number | boolean>): MicroMacroStep[];
}

const BUILTIN_MACROS = new Map<string, MicroMacroSpec>([
  [
    'dismiss-modal',
    {
      id: 'dismiss-modal',
      description: '尝试按 Escape 关闭非预期模态框（optional，无弹窗不报错）',
      requiredParams: [],
      compile: () => [{ action: 'press', key: 'escape', optional: true }],
    },
  ],
  [
    'focus-and-type',
    {
      id: 'focus-and-type',
      description: '点击指定坐标并输入文本（可选回车）',
      requiredParams: ['x', 'y', 'text'],
      compile: (params) => {
        const steps: MicroMacroStep[] = [
          { action: 'click', x: Number(params.x), y: Number(params.y) },
          { action: 'type', text: String(params.text), submit: params.submit === true },
        ];
        return steps;
      },
    },
  ],
  [
    'search-submit',
    {
      id: 'search-submit',
      description: '在搜索框坐标点击、输入关键词、回车并等待结果稳定',
      requiredParams: ['x', 'y', 'query'],
      compile: (params) => [
        { action: 'click', x: Number(params.x), y: Number(params.y) },
        { action: 'type', text: String(params.query), submit: true },
        { action: 'wait', seconds: 0.3 },
      ],
    },
  ],
  [
    'uia-set-and-invoke',
    {
      id: 'uia-set-and-invoke',
      description: '通过 UIA ref 填入文本并触发目标控件（零焦点、零截图）',
      requiredParams: ['inputRef', 'value', 'buttonRef'],
      compile: (params) => [
        { action: 'uia', op: 'setValue', ref: String(params.inputRef), value: String(params.value) },
        { action: 'uia', op: 'invoke', ref: String(params.buttonRef) },
      ],
    },
  ],
]);

export function listMicroMacros(): Array<{ id: string; description: string; requiredParams: string[] }> {
  return [...BUILTIN_MACROS.values()].map(({ id, description, requiredParams }) => ({
    id,
    description,
    requiredParams: [...requiredParams],
  }));
}

/**
 * Compiles a named micro-macro into validated non-outward steps ready for `runBatch`.
 */
export function compileMicroMacro(
  id: string,
  params: Record<string, string | number | boolean> = {},
): MicroMacroStep[] {
  const macro = BUILTIN_MACROS.get(id);
  if (!macro) {
    const known = [...BUILTIN_MACROS.keys()].join('、');
    throw new Error(`不认识微宏 ${id}，可用：${known}`);
  }
  for (const key of macro.requiredParams) {
    if (params[key] === undefined || params[key] === '') {
      throw new Error(`微宏 ${id} 缺少参数 ${key}`);
    }
  }
  const steps = macro.compile(params);
  for (const step of steps) {
    if (step.outward === true) {
      throw new Error(`安全拒绝：微宏 ${id} 不允许包含 outward:true 不可逆步骤`);
    }
  }
  return steps;
}
