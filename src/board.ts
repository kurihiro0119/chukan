/** マイタスク画面の表示用データ。本人の分だけを組み立てる。 */
import { displayCol, freeToday, nextTask, planView, wipCount } from './flows.ts';
import { activeTasks, doneSince, recentMessages } from './ledger.ts';
import { estimateMin, rank } from './planner.ts';
import { label, threeLines } from './summary.ts';
import { lastSynced } from './sync.ts';
import { fmtDateJa, fmtMin, fmtWait, hoursBetween, localDate, localHM, zonedToUtc } from './time.ts';
import type { Column, Ctx, Member, Task } from './types.ts';

export interface Card {
  id: string;
  col: Column;
  head: string;
  title: string;
  sub: string;
  url: string | null;
  today: boolean;
  candidate: boolean;
  late: boolean;
  suggestDone: boolean;
  hold: boolean;
  canFile: boolean;
}

const KIND = { impl: '実装', review: 'レビュー', reply: '返信', decision: '判断' } as const;
const SOURCE = { linear: 'Linear', slack: 'Slack', gmail: 'Gmail' } as const;
const PRIORITY: Record<number, string> = { 1: '優先度 緊急', 2: '優先度 高', 3: '優先度 中', 4: '優先度 低' };

function card(ctx: Ctx, member: Member, t: Task, todayIds: Set<string>): Card {
  const now = ctx.now();
  const col = displayCol(t);
  const est = fmtMin(estimateMin(t, member.estimate_bias));
  const waitH = hoursBetween(t.waiting_since ?? t.created_at, now);
  const late = !!t.requester_name && col !== 'done' && col !== 'waiting' && waitH >= ctx.cfg.staleRequestHours;
  const who = t.requester_name ? `${t.requester_name}さん` : null;
  let head = t.key ? `${t.key} · ${KIND[t.kind]}` : `${t.excerpt ?? SOURCE[t.source]} · ${KIND[t.kind]}`;
  let sub: string;
  switch (col) {
    case 'inbox':
      head = t.excerpt ?? SOURCE[t.source];
      sub = late ? `${fmtWait(waitH)}待たせています` : `${fmtWait(waitH)}前`;
      break;
    case 'todo':
      sub = [
        who ? (late ? `${who}を${fmtWait(waitH)}待たせています` : `${who}が待っています`)
          : t.due_date ? `期限 ${Number(t.due_date.slice(5, 7))}/${Number(t.due_date.slice(8, 10))}` : PRIORITY[t.priority],
        est,
      ].filter(Boolean).join(' · ');
      break;
    case 'doing': {
      const days = t.started_at ? Math.floor(hoursBetween(t.started_at, now) / 24) : 0;
      sub = t.started_at && localDate(new Date(t.started_at), member.tz) === localDate(now, member.tz) ? '今日着手' : `着手から${Math.max(1, days)}日`;
      break;
    }
    case 'waiting':
      sub = `${t.hold ? 'ブロック中' : (t.linear_state_name ?? '相手の対応待ち')} · ${fmtWait(hoursBetween(t.last_activity_at, now))}`;
      break;
    default:
      sub = t.done_at ? `${localHM(new Date(t.done_at), member.tz)} 完了` : '完了';
  }
  return {
    id: t.id, col, head, title: t.title, sub, url: t.url, today: todayIds.has(t.id),
    candidate: t.confidence === 'candidate', late, suggestDone: !!t.suggest_done && col !== 'done',
    hold: !!t.hold, canFile: !t.linear_id && col !== 'done',
  };
}

export async function boardView(ctx: Ctx, member: Member): Promise<unknown> {
  const now = ctx.now();
  const date = localDate(now, member.tz);
  const view = planView(ctx, member);
  const todayOrder = new Map((view?.items ?? []).filter((x) => x.item.outcome === null).map((x, i) => [x.task.id, i]));
  const todayIds = new Set(todayOrder.keys());
  const tasks = activeTasks(ctx, member.id);
  const order = new Map(rank(tasks, now, date, member.estimate_bias, ctx.cfg.staleRequestHours).map((r, i) => [r.task.id, i]));
  const sorted = tasks.slice().sort((a, b) =>
    (todayOrder.get(a.id) ?? 100 + (order.get(a.id) ?? 900)) - (todayOrder.get(b.id) ?? 100 + (order.get(b.id) ?? 900))
    || (a.waiting_since ?? a.created_at).localeCompare(b.waiting_since ?? b.created_at));
  const dayStart = zonedToUtc(date, '00:00', member.tz).toISOString();
  const cards = [...sorted, ...doneSince(ctx, member.id, dayStart)].map((t) => card(ctx, member, t, todayIds));
  const columns: Record<Column, Card[]> = { inbox: [], todo: [], doing: [], waiting: [], done: [] };
  for (const c of cards) columns[c.col].push(c);

  const next = nextTask(ctx, member);
  return {
    me: { id: member.id, name: member.name, role: member.role },
    date: fmtDateJa(date),
    freeMin: view ? view.plan.free_min : await freeToday(ctx, member),
    plannedMin: view?.plannedMin ?? null,
    planStatus: view?.plan.status ?? null,
    synced: lastSynced(ctx, member.id),
    wip: { count: wipCount(ctx, member), limit: ctx.cfg.wipLimit },
    next: next && { id: next.id, label: label(next), lines: threeLines(next), doing: next.col === 'doing' },
    columns,
    messages: recentMessages(ctx, member.id).map((m) => ({
      id: m.id, direction: m.direction, kind: m.kind, resolved: !!m.resolved,
      at: localHM(new Date(m.created_at), member.tz), body: JSON.parse(m.body) as unknown,
    })),
    connections: { slack: !!member.slack_user_token, google: !!member.google_refresh_token, gmail: !!member.gmail_enabled },
    demo: ctx.cfg.demo,
  };
}
