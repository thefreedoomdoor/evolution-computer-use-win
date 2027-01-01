// bench/evocu-bench/ab/grade.ts
// Target-side graders for the A/B runner: T1/T4/T7 read GET /api/ab/state (order-preserving event arrays);
// T3/T5 read the WinForms -OutFile JSON written by the local target the runner started itself.

import { asRecord } from './events.ts';
import { T7_BACKUP_RE, T7_PROCEDURE, type AbTargetState, type GradeCheck, type GradeResult } from './types.ts';

export function emptyTargetState(): AbTargetState {
  return { exam: [], card: [], ticket: [], approval: [] };
}

export function lastOf<T>(items: T[] | undefined | null): T | undefined {
  return Array.isArray(items) && items.length > 0 ? items[items.length - 1] : undefined;
}

function one(check: GradeCheck): GradeResult {
  return { passed: check.ok, checks: [check], detail: `${check.ok ? '通过' : '未通过'}：${check.detail}` };
}

function clip(text: string, max = 400): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** T1: the last exam event must be a perfect submission with all 100 questions answered. */
export function gradeT1(state: AbTargetState): GradeResult {
  const last = lastOf(state.exam);
  if (!last) return one({ name: 'T1 exam 末条 score=100 && total=100 && answered>=100', ok: false, detail: 'state.exam 为空（未交卷或未收到 /api/ab/event）' });
  const score = last.score;
  const total = last.total;
  const answered = last.answered;
  const ok = score === 100 && total === 100 && typeof answered === 'number' && answered >= 100;
  return one({ name: 'T1 exam 末条 score=100 && total=100 && answered>=100', ok, detail: `score=${String(score)}, total=${String(total)}, answered=${String(answered)}` });
}

/** T4: the last card event must be a victory within 3 turns. */
export function gradeT4(state: AbTargetState): GradeResult {
  const last = lastOf(state.card);
  if (!last) return one({ name: 'T4 card 末条 status=won && turn<=3', ok: false, detail: 'state.card 为空（游戏未结束或未收到 /api/ab/event）' });
  const status = last.status;
  const turn = last.turn;
  const ok = status === 'won' && typeof turn === 'number' && turn <= 3;
  return one({ name: 'T4 card 末条 status=won && turn<=3', ok, detail: `status=${String(status)}, turn=${String(turn)}` });
}

export interface T7ProcedureFiles { currentExists: boolean; backups: string[]; files: string[]; folder: string }

/** T7: ticket created through the repaired procedure (v2-mutated mode) + library backup files preserved. */
export function gradeT7(state: AbTargetState, files: T7ProcedureFiles): GradeResult {
  const last = lastOf(state.ticket);
  const ticketOk = !!last && last.title === '改版自愈验证单' && last.owner === '陈汐' && last.tag === 'UI' && last.mode === 'v2-mutated';
  const ticketDetail = last
    ? `title=${String(last.title)}, owner=${String(last.owner)}, tag=${String(last.tag)}, mode=${String(last.mode)}`
    : 'state.ticket 为空（未创建工单或未收到 /api/ab/event）';
  const backupNames = files.files.filter((name) => T7_BACKUP_RE.test(name)).sort();
  const backupOk = backupNames.length >= 1;
  const backupDetail = `备份 ${backupNames.length ? backupNames.join('、') : '无'}；当前操作文件${files.currentExists ? '存在' : '缺失'}（${files.folder}；期望同名覆盖保留 ${T7_PROCEDURE.name}.v<n>.json）`;
  const checks: GradeCheck[] = [
    { name: 'T7 ticket 末条 title=改版自愈验证单 && owner=陈汐 && tag=UI && mode=v2-mutated', ok: ticketOk, detail: ticketDetail },
    { name: 'T7 程序库备份文件保留（procedure_save 同名覆盖产生 .v<n>.json）', ok: backupOk, detail: backupDetail },
  ];
  const passed = checks.every((c) => c.ok);
  return { passed, checks, detail: `${passed ? '通过' : '未通过'}：${ticketDetail}；${backupDetail}` };
}

/** T3: the WinForms -OutFile JSON must match the prompt values exactly. */
export function gradeT3(out: unknown): GradeResult {
  const rec = asRecord(out);
  if (!rec) return one({ name: 'T3 WinForms 输出 name=Alpha-Record-01 / department=Finance / verified=true / note=Background zero-focus check', ok: false, detail: 'WinForms 输出文件缺失或不是 JSON（表单未提交或窗口未正确操作）' });
  const ok = rec.name === 'Alpha-Record-01' && rec.department === 'Finance' && rec.verified === true && rec.note === 'Background zero-focus check';
  return one({
    name: 'T3 WinForms 输出 name=Alpha-Record-01 / department=Finance / verified=true / note=Background zero-focus check',
    ok,
    detail: `name=${String(rec.name)}, department=${String(rec.department)}, verified=${String(rec.verified)}, note=${String(rec.note)}`,
  });
}

export interface T5Expected { rows: Array<{ orderId: string; amount: number }>; totalAmount: number }

/** T5: the WinForms summary must hold exactly the 15 ledger rows in order with the exact total. */
export function gradeT5(out: unknown, expected: T5Expected): GradeResult {
  const rec = asRecord(out);
  if (!rec) return one({ name: 'T5 记账输出 count=15 && totalAmount 一致 && 15 条 orderId 顺序一致', ok: false, detail: 'WinForms 输出文件缺失或不是 JSON（未点击 Summarize 或窗口未正确操作）' });
  const count = rec.count;
  const totalAmount = typeof rec.totalAmount === 'number' ? rec.totalAmount : Number(rec.totalAmount);
  const rows = Array.isArray(rec.rows) ? rec.rows : [];
  const countOk = count === 15;
  const totalOk = Number.isFinite(totalAmount) && Math.abs(totalAmount - expected.totalAmount) < 0.01;
  const orderOk = rows.length === 15 && rows.every((row, i) => asRecord(row)?.orderId === expected.rows[i]?.orderId);
  const ok = countOk && totalOk && orderOk;
  const firstMismatch = rows.length === 15
    ? rows.findIndex((row, i) => asRecord(row)?.orderId !== expected.rows[i]?.orderId)
    : -1;
  return one({
    name: 'T5 记账输出 count=15 && totalAmount 一致 && 15 条 orderId 顺序一致',
    ok,
    detail: clip(`count=${String(count)}, totalAmount=${String(totalAmount)}（期望 ${expected.totalAmount}）, rows=${rows.length}, orderId 顺序${orderOk ? '一致' : `不一致（首个不同位置 ${firstMismatch >= 0 ? firstMismatch + 1 : '行数不足'}）`}`),
  });
}
