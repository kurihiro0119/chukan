import { randomUUID } from 'node:crypto';
import { all, get, insert, run, update } from './db.ts';
import type { Ctx, Dm, Member, Outcome, Plan, PlanItem, Task } from './types.ts';

export const iso = (d: Date): string => d.toISOString();

/* ---------- メンバー ---------- */

export function listMembers(ctx: Ctx): Member[] {
  return all<Member>(ctx.db, 'SELECT * FROM members WHERE active=1 ORDER BY name');
}
export function getMember(ctx: Ctx, id: string): Member | undefined {
  return get<Member>(ctx.db, 'SELECT * FROM members WHERE id=?', id);
}
export function memberBy(ctx: Ctx, col: 'linear_user_id' | 'slack_user_id' | 'email', value: string | null): Member | undefined {
  if (!value) return undefined;
  return get<Member>(ctx.db, `SELECT * FROM members WHERE ${col}=? AND active=1`, value);
}

/* ---------- タスク ---------- */

export function getTask(ctx: Ctx, id: string): Task | undefined {
  return get<Task>(ctx.db, 'SELECT * FROM tasks WHERE id=?', id);
}

/** 本人のタスクを id か ENG-123 形式のキーで探す。他人のタスクは返さない。 */
export function findOwnTask(ctx: Ctx, member: Member, ref: string): Task | undefined {
  return get<Task>(
    ctx.db,
    'SELECT * FROM tasks WHERE owner_id=? AND archived_at IS NULL AND (id=? OR upper(key)=upper(?))',
    member.id, ref, ref,
  );
}

/** ボードに出す本人のタスク(却下・取り消し済みを除く)。完了は直近のものだけ。 */
export function activeTasks(ctx: Ctx, memberId: string): Task[] {
  return all<Task>(
    ctx.db,
    `SELECT * FROM tasks WHERE owner_id=? AND archived_at IS NULL AND dismissed_at IS NULL AND col!='done'`,
    memberId,
  );
}
export function doneSince(ctx: Ctx, memberId: string, sinceIso: string): Task[] {
  return all<Task>(
    ctx.db,
    `SELECT * FROM tasks WHERE owner_id=? AND archived_at IS NULL AND col='done' AND done_at>=? ORDER BY done_at`,
    memberId, sinceIso,
  );
}

export function newTask(ctx: Ctx, t: Partial<Task> & Pick<Task, 'owner_id' | 'kind' | 'title' | 'source' | 'source_ref' | 'col'>): Task {
  const now = iso(ctx.now());
  const row = { id: randomUUID(), last_activity_at: now, created_at: now, updated_at: now, ...t };
  insert(ctx.db, 'tasks', row);
  return getTask(ctx, row.id)!;
}

export function patchTask(ctx: Ctx, id: string, patch: Partial<Task>): Task {
  update(ctx.db, 'tasks', { id }, { ...patch, updated_at: iso(ctx.now()) });
  return getTask(ctx, id)!;
}

export function logEvent(ctx: Ctx, memberId: string | null, taskId: string | null, type: string, data?: unknown): void {
  insert(ctx.db, 'events', { member_id: memberId, task_id: taskId, type, data: data === undefined ? null : JSON.stringify(data), at: iso(ctx.now()) });
}

/* ---------- 計画 ---------- */

export function getPlan(ctx: Ctx, memberId: string, date: string): Plan | undefined {
  return get<Plan>(ctx.db, 'SELECT * FROM plans WHERE member_id=? AND date=?', memberId, date);
}
export function planItems(ctx: Ctx, planId: number): PlanItem[] {
  return all<PlanItem>(ctx.db, 'SELECT * FROM plan_items WHERE plan_id=? ORDER BY position', planId);
}
export function setOutcome(ctx: Ctx, memberId: string, date: string, taskId: string, outcome: Outcome | null): void {
  const plan = getPlan(ctx, memberId, date);
  if (plan) update(ctx.db, 'plan_items', { plan_id: plan.id, task_id: taskId }, { outcome });
}

/* ---------- DM の記録 ---------- */

export interface MessageRow {
  id: number;
  member_id: string;
  direction: 'in' | 'out';
  kind: string;
  body: string;
  resolved: number;
  created_at: string;
}

/** DM を記録して送る。Slack が未設定でも Web の DM 欄で読める。 */
export async function notify(ctx: Ctx, member: Member, dm: Dm): Promise<void> {
  insert(ctx.db, 'messages', { member_id: member.id, direction: 'out', kind: dm.kind, body: JSON.stringify(dm), created_at: iso(ctx.now()) });
  try {
    await ctx.chat.send(member, dm);
  } catch (e) {
    ctx.log(`DM の送信に失敗: ${member.name}`, e);
  }
}
export function recordIncoming(ctx: Ctx, member: Member, text: string): void {
  insert(ctx.db, 'messages', { member_id: member.id, direction: 'in', kind: 'text', body: JSON.stringify({ text }), created_at: iso(ctx.now()) });
}
export function resolveMessage(ctx: Ctx, memberId: string, messageId: number): void {
  run(ctx.db, 'UPDATE messages SET resolved=1 WHERE id=? AND member_id=?', messageId, memberId);
}
export function recentMessages(ctx: Ctx, memberId: string, limit = 40): MessageRow[] {
  return all<MessageRow>(ctx.db, 'SELECT * FROM (SELECT * FROM messages WHERE member_id=? ORDER BY id DESC LIMIT ?) ORDER BY id', memberId, limit);
}

/* ---------- ジョブの二重実行防止 ---------- */

export function claimJob(ctx: Ctx, memberId: string, job: string, slot: string): boolean {
  const before = get<{ c: number }>(ctx.db, 'SELECT count(*) c FROM job_runs WHERE member_id=? AND job=? AND slot=?', memberId, job, slot)!.c;
  if (before) return false;
  insert(ctx.db, 'job_runs', { member_id: memberId, job, slot }, true);
  return true;
}
