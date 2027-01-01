// bench/evocu-bench/ab/types.ts
// Shared types for the v0.9 real-LLM A/B runner (bench/evocu-bench/ab) and its report generator.

export type GroupId = 'follow-host' | 'adaptive' | 'fast';
export type AbTaskId = 't1' | 't3' | 't4' | 't5' | 't7';

export const GROUP_IDS: GroupId[] = ['follow-host', 'adaptive', 'fast'];
export const AB_TASK_IDS: AbTaskId[] = ['t1', 't3', 't4', 't5', 't7'];

/** The seeded T7 procedure (from tasks/t6-bm25-replay.ts buildT6TicketProcedure) and its backup naming. */
export const T7_PROCEDURE = { category: '工单协作', name: '创建研发工单', path: '工单协作/创建研发工单' } as const;
/** procedure_save keeps replaced versions as <name>.v<n>.json (src/procedures/library.ts replace()). */
export const T7_BACKUP_RE = /^创建研发工单\.v(\d+)\.json$/;

export interface GradeCheck { name: string; ok: boolean; detail: string }
export interface GradeResult { passed: boolean; checks: GradeCheck[]; detail: string }

export interface AbUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  /** Sum of usage.reasoningTokens over step_end events; null when no event reported it. */
  reasoningTokens: number | null;
}

/** steps[i] = { index, effort, lane, reason }: effort from session request/header, lane/reason from audit-live.tsv. */
export interface AbStep { index: number; effort: string | null; lane: string | null; reason: string | null }

export interface ModelSelectionInfo { provider: string; model: string; reasoningEffort: string | null }

export interface AbRunAuditSummary {
  rows: number;
  ok: number;
  retries: number;
  laneCounts: Record<string, number>;
  effortCounts: Record<string, number>;
  reasonCounts: Record<string, number>;
  detail: string;
}

export interface AbRunRecord {
  group: GroupId;
  task: AbTaskId;
  repeat: number;
  startedAt: string;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  success: boolean;
  checks: GradeCheck[];
  detail: string;
  sessionId: string | null;
  events: { sessionSeen: boolean; finalSeen: boolean; stepEndCount: number; malformedLines: number };
  usage: AbUsage;
  steps: AbStep[];
  modelSelections: { count: number; sequence: ModelSelectionInfo[] };
  sessionDetail: string;
  audit: AbRunAuditSummary;
  promptSha256: string;
  rawNdjson: string;
  rawStderr: string;
  error: string | null;
}

export interface AbGroupConfigView {
  id: GroupId;
  label: string;
  description: string;
  env: Record<string, string>;
  allowedEfforts: string[];
  fastEffort: string | null;
  elevatedEffort: string | null;
}

export interface AbResultsMeta {
  generatedAt: string;
  model: string;
  declaredEfforts: string[];
  os: string;
  envNote: string;
  dshVersion: string;
  dshPath: string;
  profile: string;
  patches: string[];
  permissionMode: string | null;
  approvalPolicy: string;
  repeats: number;
  tasks: AbTaskId[];
  groups: GroupId[];
  baseUrl: string;
  dataRoot: string;
  sessionsDir: string;
  order: string;
  promptHashes: Partial<Record<AbTaskId, string>>;
}

export interface AbResults {
  meta: AbResultsMeta;
  groups: Record<GroupId, AbGroupConfigView>;
  runs: AbRunRecord[];
}

/** Shape of GET /api/ab/state on the target server (order-preserving event arrays). */
export interface AbTargetState {
  exam: Array<Record<string, unknown>>;
  card: Array<Record<string, unknown>>;
  ticket: Array<Record<string, unknown>>;
  approval: Array<Record<string, unknown>>;
}
