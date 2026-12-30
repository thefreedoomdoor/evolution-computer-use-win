import { dirname, join } from 'node:path';
import type { ProcedureLibrary, StoredProcedure } from './library.ts';
import { cut } from './run.ts';

const GUIDE_SHOWN = 500;
const DESC_SHOWN = 40;
const START_HINT = '用 page_* 自己摸索，走通了用 procedure_save 存进一个分类，再用 procedure_note 写这一类的说明。';

/** Two-letter overlap a misspelt ASCII word still needs, so bilbili finds bilibili but stray letters find nothing. */
const SIMILAR = 0.6;
/** Score ratio relative to the top match below which a lower-ranked category is dropped from close candidates. */
const CLOSE_RATIO = 0.6;
const MAX_CANDIDATES = 3;

/** Field weights: category name > 目录.md guide > operation name > operation description. */
const FIELD_WEIGHTS = {
  category: 4.0,
  guide: 2.2,
  opName: 1.8,
  opDesc: 1.0,
} as const;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

const ASCII_WORD = /^[a-z0-9]+$/u;
const SPLIT_CHUNKS = /[\s,，、。.;；:：/|()（）「」【】!！?？._-]+/u;
const SCRIPT_RUNS = /[a-z0-9]+|\p{Script=Han}+/gu;

const pairs = (word: string) => {
  const chars = [...word];
  return new Set(chars.slice(1).map((ch, i) => chars[i]! + ch));
};

/**
 * Lightweight local tokenizer:
 * - Lower-cased ASCII/alphanumeric words of length >= 2 (e.g. `weixin`, `exe`, `qq`)
 * - Overlapping Chinese bigrams for Han runs of length >= 2 (e.g. `打开微信` -> `打开`, `开微`, `微信`)
 * - Adjacent ASCII+Han boundary bigrams so mixed terms like `B站` match `B站私信`
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(SPLIT_CHUNKS)) {
    if (!raw) continue;
    const runs = [...raw.matchAll(SCRIPT_RUNS)].map(match => match[0]);
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]!;
      const isAscii = ASCII_WORD.test(run);
      if (isAscii) {
        if (run.length >= 2) out.push(run);
      } else {
        const chars = [...run];
        for (let j = 0; j + 1 < chars.length; j++) out.push(chars[j]! + chars[j + 1]!);
      }
      if (i + 1 < runs.length) {
        const next = runs[i + 1]!;
        const nextIsAscii = ASCII_WORD.test(next);
        if (isAscii !== nextIsAscii) {
          const leftChars = [...run];
          const rightChars = [...next];
          out.push(leftChars[leftChars.length - 1]! + rightChars[0]!);
        }
      }
    }
  }
  return out;
}

/** Similarity of a single query token against a document token in [0, 1]. */
function tokenSimilarity(query: string, doc: string): number {
  if (query === doc) return 1;
  if (!ASCII_WORD.test(query) || !ASCII_WORD.test(doc)) return 0;
  const shorter = Math.min(query.length, doc.length);
  const longer = Math.max(query.length, doc.length);
  if (shorter >= 3 && (query.includes(doc) || doc.includes(query))) return shorter / longer;
  if (shorter >= 4) {
    const x = pairs(query), y = pairs(doc);
    const shared = [...x].filter(pair => y.has(pair)).length;
    const dice = (2 * shared) / (x.size + y.size || 1);
    if (dice >= SIMILAR) return dice;
  }
  return 0;
}

function fieldTf(query: string, tokens: string[]): number {
  let sum = 0;
  for (const token of tokens) sum += tokenSimilarity(query, token);
  return sum;
}

function bm25Field(tf: number, dl: number, avgDl: number): number {
  if (tf <= 0 || avgDl <= 0) return 0;
  return (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgDl)));
}

interface Group { name: string; guide: string; operations: StoredProcedure[] }
interface IndexedGroup {
  group: Group;
  categoryTokens: string[];
  guideTokens: string[];
  opNameTokens: string[];
  opDescTokens: string[];
  opIndex: Array<{ entry: StoredProcedure; nameTokens: string[]; descTokens: string[] }>;
}
interface RankedGroup {
  group: Group;
  score: number;
  matchedOps: Array<{ name: string; description: string; score: number }>;
}

function groups(library: ProcedureLibrary): Group[] {
  const all = library.list();
  // Newest first: what the agent saved or fixed last is likeliest what the agent is doing now.
  const newest = (a: StoredProcedure, b: StoredProcedure) => b.modified - a.modified;
  return library.categories().map(({ name, guide }) => ({
    name,
    guide,
    operations: all.filter(entry => entry.procedure.category === name).sort(newest),
  }));
}

function rankGroups(all: Group[], target: string): RankedGroup[] {
  const queryTokens = [...new Set(tokenize(target))];
  if (!queryTokens.length || !all.length) return [];

  const indexed: IndexedGroup[] = all.map(group => {
    const opIndex = group.operations.map(entry => ({
      entry,
      nameTokens: tokenize(entry.procedure.name),
      descTokens: tokenize(entry.procedure.description),
    }));
    return {
      group,
      categoryTokens: tokenize(group.name),
      guideTokens: tokenize(group.guide),
      opNameTokens: opIndex.flatMap(op => op.nameTokens),
      opDescTokens: opIndex.flatMap(op => op.descTokens),
      opIndex,
    };
  });

  const avg = (lens: number[]) => lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length);
  const avgCat = avg(indexed.map(item => item.categoryTokens.length));
  const avgGuide = avg(indexed.map(item => item.guideTokens.length));
  const avgOpName = avg(indexed.map(item => item.opNameTokens.length));
  const avgOpDesc = avg(indexed.map(item => item.opDescTokens.length));
  const N = indexed.length;

  const idfs = queryTokens.map(q => {
    let df = 0;
    for (const item of indexed) {
      if (
        fieldTf(q, item.categoryTokens) > 0 ||
        fieldTf(q, item.guideTokens) > 0 ||
        fieldTf(q, item.opNameTokens) > 0 ||
        fieldTf(q, item.opDescTokens) > 0
      ) df++;
    }
    return df > 0 ? Math.log(1 + (N - df + 0.5) / (df + 0.5)) : 0;
  });

  const ranked: RankedGroup[] = [];
  for (const item of indexed) {
    let score = 0;
    for (let i = 0; i < queryTokens.length; i++) {
      const idf = idfs[i]!;
      if (idf <= 0) continue;
      const q = queryTokens[i]!;
      const catScore = FIELD_WEIGHTS.category * bm25Field(fieldTf(q, item.categoryTokens), item.categoryTokens.length, avgCat);
      const guideScore = FIELD_WEIGHTS.guide * bm25Field(fieldTf(q, item.guideTokens), item.guideTokens.length, avgGuide);
      const opNameScore = FIELD_WEIGHTS.opName * bm25Field(fieldTf(q, item.opNameTokens), item.opNameTokens.length, avgOpName);
      const opDescScore = FIELD_WEIGHTS.opDesc * bm25Field(fieldTf(q, item.opDescTokens), item.opDescTokens.length, avgOpDesc);
      score += idf * (catScore + guideScore + opNameScore + opDescScore);
    }
    if (score <= 0) continue;

    const matchedOps = item.opIndex
      .map(op => {
        let opScore = 0;
        for (let i = 0; i < queryTokens.length; i++) {
          const idf = idfs[i]!;
          if (idf <= 0) continue;
          const q = queryTokens[i]!;
          opScore += idf * (FIELD_WEIGHTS.opName * fieldTf(q, op.nameTokens) + FIELD_WEIGHTS.opDesc * fieldTf(q, op.descTokens));
        }
        return { name: op.entry.procedure.name, description: op.entry.procedure.description, score: opScore };
      })
      .filter(op => op.score > 0)
      .sort((a, b) => b.score - a.score);

    ranked.push({ group: item.group, score, matchedOps });
  }

  return ranked.sort((a, b) => b.score - a.score || a.group.name.localeCompare(b.group.name));
}

/**
 * A category as the agent needs it to pick an operation: the agent's note, the operation names and the folder. The names are short
 * and say what each does; parameters and steps are in the files, which the agent reads only for the one the agent picks.
 */
function section(library: ProcedureLibrary, group: Group): string {
  const lines = [group.name];
  if (group.guide.trim()) lines.push(cut(group.guide.trim(), GUIDE_SHOWN));
  const draftNames = group.operations.filter(({ procedure }) => procedure.draft).map(({ procedure }) => procedure.name);
  lines.push(group.operations.length ? `操作：${group.operations.map(({ procedure }) => procedure.draft ? `${procedure.name}（草稿，待审阅，不能回放）` : procedure.name).join('、')}` : '（这一类还没有操作）');
  if (draftNames.length) lines.push(`草稿要在 DSH 设置页「操作审阅」批准后才能回放：${draftNames.join('、')}`);
  // Files the development build left flat sit in the root, not in the 未分类 folder.
  const folders = group.operations.length ? [...new Set(group.operations.map(({ file }) => dirname(file)))] : [join(library.dir, group.name)];
  lines.push(`文件在 ${folders.join('、')}，一个操作一个 <名字>.json；要看参数和步骤就读它。`);
  return `${lines.join('\n')}\n\n用 procedure_run("${group.name}/操作名", 参数) 直接跑；没有合适的就用 page_* 自己做，走通了 procedure_save 存进来。`;
}

function candidatesText(named: string, close: RankedGroup[]): string {
  const hasMatchedOps = close.some(item => item.matchedOps.length > 0);
  if (!hasMatchedOps) {
    return `「${named}」对得上不止一类：${close.map(({ group }) => group.name).join('、')}。用 computer_use 说出其中一类的名字。`;
  }
  const lines = close.map(item => {
    if (!item.matchedOps.length) return `- ${item.group.name}`;
    const ops = item.matchedOps.slice(0, 3).map(op => `${op.name}（${cut(op.description, DESC_SHOWN)}）`).join('、');
    return `- ${item.group.name}：匹配操作 ${ops}`;
  });
  return `「${named}」对得上不止一类：\n${lines.join('\n')}\n用 computer_use 说出其中一类的名字，或直接用 procedure_run("分类/操作名", 参数)。`;
}

/**
 * What `computer_use` answers. Uses weighted BM25 across category name, 目录.md guide, operation name,
 * and operation description (Chinese bigrams + ASCII words + fuzzy typo tolerance).
 * When scores are close across multiple categories, returns Top 3 candidates with matched operation summaries.
 */
export function catalogText(library: ProcedureLibrary, target?: string): string {
  const all = groups(library);
  if (!target?.trim()) {
    if (!all.length) return `还没有学会的操作。${START_HINT}`;
    return `学会的操作：${all.map(group => `${group.name}（${group.operations.length} 个）`).join('、')}。要用某一类，用 computer_use 说出它的名字。`;
  }
  const named = target.trim();
  const ranked = rankGroups(all, named);
  if (!ranked.length) {
    if (!all.length) return `还没有学会的操作。${START_HINT}`;
    return `没有对得上「${named}」的分类（已有：${all.map(group => group.name).join('、')}）。是其中一类的话，用 procedure_note 在它的说明里写上这个叫法；不是就${START_HINT}`;
  }
  const topScore = ranked[0]!.score;
  const close = ranked.filter(entry => entry.score >= topScore * CLOSE_RATIO).slice(0, MAX_CANDIDATES);
  if (close.length > 1) return candidatesText(named, close);
  return section(library, ranked[0]!.group);
}
