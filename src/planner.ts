/**
 * プランナーのルール(設計 4章)。副作用のない関数だけを置く。
 * 優先順位はここで決め、AI は説明文の生成にしか使わない。
 */
import { dayDiff, fmtWait, hoursBetween } from './time.ts';
import type { Kind, Task } from './types.ts';

export interface Ranked {
  task: Task;
  /** 0 放置された依頼 / 1 誰かを待たせている / 2 着手済み / 3 期限が近い / 4 その他 */
  tier: number;
  /** 「なぜ今」の材料になる事実 */
  reasons: string[];
  estMin: number;
}

export const DEFAULT_EST: Record<Kind, number> = { review: 30, reply: 15, decision: 30, impl: 90 };
const PRIORITY_LABEL: Record<number, string> = { 1: '緊急', 2: '高' };

export function waitsOthers(t: Task): boolean {
  // 種別がレビュー・返信のもの、または誰かから依頼が来ているもの
  return t.kind === 'review' || t.kind === 'reply' || !!t.requester_name;
}

export function estimateMin(t: Task, bias: number): number {
  const base = t.estimate_min ?? DEFAULT_EST[t.kind];
  return Math.max(5, Math.round((base * bias) / 5) * 5);
}

export function plannable(t: Task): boolean {
  return t.confidence === 'confirmed' && (t.col === 'todo' || t.col === 'doing') && !t.hold && !t.archived_at && !t.dismissed_at;
}

export function rank(tasks: Task[], now: Date, today: string, bias: number, staleHours: number): Ranked[] {
  const ranked = tasks.filter(plannable).map((task): Ranked => {
    const reasons: string[] = [];
    const who = task.requester_name ? `${task.requester_name}さん` : '依頼者';
    const waitH = task.waiting_since ? hoursBetween(task.waiting_since, now) : 0;
    const dueIn = task.due_date ? dayDiff(today, task.due_date) : null;
    let tier = 4;
    if (dueIn !== null && dueIn <= 2) tier = 3;
    if (task.col === 'doing') tier = 2;
    if (waitsOthers(task)) tier = waitH >= staleHours ? 0 : 1;

    if (waitsOthers(task)) reasons.push(task.waiting_since ? `${who}が${fmtWait(waitH)}待っている` : `${who}が待っている`);
    if (dueIn !== null && dueIn < 0) reasons.push(`期限を${-dueIn}日過ぎている`);
    else if (dueIn === 0) reasons.push('期限が今日');
    else if (dueIn === 1) reasons.push('期限が明日');
    else if (dueIn !== null && dueIn <= 2) reasons.push(`期限まであと${dueIn}日`);
    if (task.col === 'doing') reasons.push('すでに着手している');
    if (PRIORITY_LABEL[task.priority]) reasons.push(`優先度が${PRIORITY_LABEL[task.priority]}`);
    return { task, tier, reasons, estMin: estimateMin(task, bias) };
  });

  const prio = (t: Task): number => (t.priority === 0 ? 5 : t.priority);
  return ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier <= 1) {
      const d = (a.task.waiting_since ?? a.task.created_at).localeCompare(b.task.waiting_since ?? b.task.created_at);
      if (d) return d;
    }
    const due = (a.task.due_date ?? '9999').localeCompare(b.task.due_date ?? '9999');
    if (due) return due;
    if (prio(a.task) !== prio(b.task)) return prio(a.task) - prio(b.task);
    return a.task.created_at.localeCompare(b.task.created_at);
  });
}

/** 空き時間の一定割合(既定7割)に収まる分だけを、順位の高い方から最大 max 件選ぶ。 */
export function select(ranked: Ranked[], capacityMin: number, max: number): Ranked[] {
  const picks: Ranked[] = [];
  let used = 0;
  for (const r of ranked) {
    if (picks.length >= max) break;
    // 1件目は収まらなくても入れる(空の計画を出さない)
    if (used + r.estMin <= capacityMin || picks.length === 0) {
      picks.push(r);
      used += r.estMin;
    }
  }
  return picks;
}

/** 夕方の実績から見積のズレを補正する。ratios は 実績÷見積。 */
export function nextBias(bias: number, ratios: number[]): number {
  if (!ratios.length) return bias;
  const sorted = ratios.map((r) => Math.min(3, Math.max(0.5, r))).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const next = bias * 0.8 + median * 0.2;
  return Math.round(Math.min(2, Math.max(0.7, next)) * 100) / 100;
}
