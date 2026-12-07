/**
 * チームダッシュボードの集計(要件 3.7)。
 * 管理者に見せるのは件数と、チームで共有済みの Linear チケットだけ。
 * 個人の計画の中身と、Slack・Gmail 由来の依頼の題名は出さない。
 */
import { all } from './db.ts';
import { displayCol } from './flows.ts';
import { listMembers } from './ledger.ts';
import { fmtWait, hoursBetween } from './time.ts';
import type { Ctx, Task } from './types.ts';

export interface TeamView {
  totals: { doing: number; members: number; wipLimit: number; reviews: number; reviewsOver24h: number; stale: number };
  members: { name: string; doing: number; reviews: number; over: boolean }[];
  waits: { from: string; to: string; label: string; wait: string; late: boolean }[];
  stale: { label: string; owner: string; days: number }[];
  suggestion: string | null;
}

const publicLabel = (t: Task): string => (t.key ? `${t.key} ${t.title}` : t.source === 'gmail' ? 'メールの依頼' : 'Slack の依頼');

export function teamView(ctx: Ctx): TeamView {
  const now = ctx.now();
  const members = listMembers(ctx);
  const nameOf = new Map(members.map((m) => [m.id, m.name]));
  const tasks = all<Task>(ctx.db, `SELECT * FROM tasks WHERE archived_at IS NULL AND dismissed_at IS NULL AND col!='done'`)
    .filter((t) => nameOf.has(t.owner_id));

  // 候補止まりの依頼も負荷に数える(依頼が簡単になってタスクが増えるのを見えるようにする)
  const isReview = (t: Task): boolean => t.kind === 'review' && displayCol(t) !== 'waiting';
  const rows = members.map((m) => {
    const mine = tasks.filter((t) => t.owner_id === m.id);
    const doing = mine.filter((t) => displayCol(t) === 'doing').length;
    const reviews = mine.filter(isReview).length;
    return { id: m.id, name: m.name, doing, reviews, over: doing > ctx.cfg.wipLimit || reviews >= 3 };
  });

  const reviews = tasks.filter(isReview);
  const waits = tasks
    .filter((t) => t.requester_name && t.waiting_since && (t.kind === 'review' || t.kind === 'reply') && displayCol(t) !== 'waiting')
    .map((t) => ({ t, hours: hoursBetween(t.waiting_since!, now) }))
    .sort((a, b) => b.hours - a.hours)
    .slice(0, 8)
    .map(({ t, hours }) => ({
      from: nameOf.get(t.owner_id)!, to: t.requester_name!, label: t.key ?? publicLabel(t),
      wait: fmtWait(hours), late: hours >= ctx.cfg.staleRequestHours,
    }));

  const stale = tasks
    .filter((t) => t.confidence === 'confirmed' && (t.col === 'doing' || t.col === 'waiting' || t.source !== 'linear'))
    .map((t) => ({ t, days: Math.floor(hoursBetween(t.last_activity_at, now) / 24) }))
    .filter((x) => x.days >= ctx.cfg.staleTaskDays)
    .sort((a, b) => b.days - a.days)
    .map(({ t, days }) => ({ label: publicLabel(t), owner: nameOf.get(t.owner_id)!, days }));

  // 負荷調整の提案はルールで出す
  let suggestion: string | null = null;
  const busiest = [...rows].sort((a, b) => b.reviews - a.reviews)[0];
  const lightest = [...rows].filter((r) => r.doing < ctx.cfg.wipLimit || r.reviews === 0).sort((a, b) => a.reviews + a.doing - (b.reviews + b.doing))[0];
  if (busiest && lightest && busiest.id !== lightest.id && busiest.reviews >= 3 && busiest.reviews - lightest.reviews >= 2) {
    const n = Math.floor((busiest.reviews - lightest.reviews) / 2);
    suggestion = `${busiest.name}さんのレビュー${busiest.reviews}件のうち${n}件を、余裕のある${lightest.name}さんに回すと待ちが減ります。`;
  }

  return {
    totals: {
      doing: rows.reduce((s, r) => s + r.doing, 0), members: rows.length, wipLimit: ctx.cfg.wipLimit,
      reviews: reviews.length,
      reviewsOver24h: reviews.filter((t) => t.waiting_since && hoursBetween(t.waiting_since, now) >= ctx.cfg.staleRequestHours).length,
      stale: stale.length,
    },
    members: rows.map(({ name, doing, reviews: r, over }) => ({ name, doing, reviews: r, over })),
    waits, stale, suggestion,
  };
}
