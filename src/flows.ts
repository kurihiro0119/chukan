/**
 * 1日の流れ(設計 5章)と、カード・受信箱の操作。
 * AI を呼ぶのは buildPlan(朝と組み直し)だけ。完了報告への返答は保存済みの3行を返す。
 */
import { all, get, insert, run, update } from './db.ts';
import {
  activeTasks, findOwnTask, getPlan, getTask, iso, logEvent, notify, patchTask, planItems, setOutcome,
} from './ledger.ts';
import { estimateMin, nextBias, plannable, rank, select, type Ranked } from './planner.ts';
import { ensureSummaries, fallbackSummary, label, threeLines } from './summary.ts';
import { pullMember, pushColumn, stateForColumn, upsertIssue } from './sync.ts';
import { signToken } from './crypto.ts';
import { fmtMin, fmtWait, freeMinutes, hoursBetween, localDate, zonedToUtc } from './time.ts';
import type { Column, Ctx, Dm, DmBlock, Member, Outcome, Plan, PlanItem, Task } from './types.ts';

/** 利用者に見せてよい失敗(400 で返す)。 */
export class UserError extends Error {}

/** 表示上の列。ブロック中のものは「待ち」に出す。 */
export function displayCol(t: Task): Column {
  return t.hold && t.col !== 'done' ? 'waiting' : t.col;
}

const today = (ctx: Ctx, m: Member): string => localDate(ctx.now(), m.tz);

/* ---------- 空き時間 ---------- */

export async function freeToday(ctx: Ctx, member: Member): Promise<number> {
  const now = ctx.now();
  const date = localDate(now, member.tz);
  const dayStart = zonedToUtc(date, ctx.cfg.morningAt, member.tz);
  const start = now > dayStart ? now : dayStart;
  const end = zonedToUtc(date, ctx.cfg.workEnd, member.tz);
  let busy = ctx.cfg.lunch
    ? [{ start: zonedToUtc(date, ctx.cfg.lunch[0], member.tz), end: zonedToUtc(date, ctx.cfg.lunch[1], member.tz) }]
    : [];
  try {
    busy = busy.concat(await ctx.calendar.busy(member, start, end));
  } catch (e) {
    ctx.log(`カレンダーの取得に失敗(会議なしとして計算): ${member.name}`, e);
  }
  return freeMinutes(start, end, busy);
}

/* ---------- 計画 ---------- */

export interface PlanView {
  plan: Plan;
  items: { task: Task; item: PlanItem }[];
  /** まだ終わっていない分の合計(分) */
  plannedMin: number;
}

export function planView(ctx: Ctx, member: Member): PlanView | null {
  const plan = getPlan(ctx, member.id, today(ctx, member));
  if (!plan) return null;
  const items = planItems(ctx, plan.id)
    .map((item) => ({ item, task: getTask(ctx, item.task_id)! }))
    .filter((x) => x.task && !x.task.archived_at);
  const open = items.filter((x) => x.item.outcome === null && x.task.col !== 'done');
  return { plan, items, plannedMin: open.reduce((s, x) => s + x.item.est_min, 0) };
}

function ranked(ctx: Ctx, member: Member): Ranked[] {
  return rank(activeTasks(ctx, member.id), ctx.now(), today(ctx, member), member.estimate_bias, ctx.cfg.staleRequestHours);
}

/** ルールで今日の計画を作り、3行まとめを保存する。朝と「組み直す」で1回ずつ呼ぶ。 */
export async function buildPlan(ctx: Ctx, member: Member): Promise<PlanView> {
  const date = today(ctx, member);
  const freeMin = await freeToday(ctx, member);
  const capacity = Math.floor(freeMin * ctx.cfg.fillRatio);

  let plan = getPlan(ctx, member.id, date);
  if (!plan) {
    insert(ctx.db, 'plans', { member_id: member.id, date, free_min: freeMin, capacity_min: capacity, created_at: iso(ctx.now()) });
    plan = getPlan(ctx, member.id, date)!;
  } else {
    update(ctx.db, 'plans', { id: plan.id }, { free_min: freeMin, capacity_min: capacity, status: 'proposed' });
  }
  // 今日すでに結果が付いたもの(完了・見送り・入れ替え)は計画に戻さない
  run(ctx.db, 'DELETE FROM plan_items WHERE plan_id=? AND outcome IS NULL', plan.id);
  const closed = new Set(planItems(ctx, plan.id).map((i) => i.task_id));
  const open = (rs: Ranked[]): Ranked[] => rs.filter((r) => !closed.has(r.task.id));

  await ensureSummaries(ctx, open(ranked(ctx, member)).slice(0, ctx.cfg.maxPlanItems + 3), date);
  const picks = select(open(ranked(ctx, member)), capacity, ctx.cfg.maxPlanItems);
  picks.forEach((r, i) => insert(ctx.db, 'plan_items', { plan_id: plan.id, task_id: r.task.id, position: closed.size + i, est_min: r.estMin }));
  logEvent(ctx, member.id, null, 'plan_built', { freeMin, capacity, items: picks.length });
  return planView(ctx, member)!;
}

/** 次の1件。計画があれば計画の順、なければその場でルールから決める。 */
export function nextTask(ctx: Ctx, member: Member): Task | null {
  const view = planView(ctx, member);
  if (view) {
    const hit = view.items.find((x) => x.item.outcome === null && plannable(x.task));
    return hit?.task ?? null;
  }
  const first = ranked(ctx, member)[0];
  if (!first) return null;
  if (first.task.sum_what) return first.task;
  const fb = fallbackSummary(first);
  return { ...first.task, sum_what: fb.what, sum_why: fb.why, sum_done: fb.done };
}

function staleInbox(ctx: Ctx, member: Member): { task: Task; hours: number }[] {
  const now = ctx.now();
  return activeTasks(ctx, member.id)
    .filter((t) => t.col === 'inbox' && t.confidence === 'candidate')
    .map((task) => ({ task, hours: hoursBetween(task.waiting_since ?? task.created_at, now) }))
    .filter((x) => x.hours >= ctx.cfg.staleRequestHours)
    .sort((a, b) => b.hours - a.hours);
}

function staleNotice(ctx: Ctx, member: Member): DmBlock[] {
  const stale = staleInbox(ctx, member);
  if (!stale.length) return [];
  const names = [...new Set(stale.map((s) => s.task.requester_name).filter(Boolean))].map((n) => `${n}さん`).join('、');
  return [{ t: 'text', tone: 'warn', text: `受信箱に${fmtWait(stale[0]!.hours)}待ちの依頼が${stale.length}件あります${names ? `(${names})` : ''}` }];
}

export function boardLink(ctx: Ctx, member: Member): string {
  // ドメイン限定のログインを使うときは、リンクだけでは入れないようにする
  if (ctx.cfg.allowedDomain) return ctx.cfg.baseUrl;
  return `${ctx.cfg.baseUrl}/login?t=${signToken(ctx.cfg.secret, { m: member.id }, 12 * 3600, ctx.now().getTime())}`;
}

function planDm(ctx: Ctx, member: Member, view: PlanView, kind: Dm['kind'], greeting: string): Dm {
  const open = view.items.filter((x) => x.item.outcome === null && x.task.col !== 'done');
  if (!open.length) {
    return { kind, blocks: [{ t: 'text', bold: true, text: `${greeting}今日の計画に入れるタスクはありません。` }, ...staleNotice(ctx, member)] };
  }
  return {
    kind,
    blocks: [
      { t: 'text', bold: true, text: `${greeting}今日は${open.length}件です(空き ${fmtMin(view.plan.free_min)}のうち ${fmtMin(view.plannedMin)})` },
      { t: 'list', items: open.map((x) => `${label(x.task)} · ${fmtMin(x.item.est_min)}`) },
      ...staleNotice(ctx, member),
      { t: 'actions', actions: [{ id: 'plan.ok', label: 'この計画でOK', primary: true }, { id: 'plan.swap', label: '入れ替える' }] },
      { t: 'link', url: boardLink(ctx, member), label: 'ボードを開く' },
    ],
  };
}

function nextBlocks(ctx: Ctx, member: Member): DmBlock[] {
  const next = nextTask(ctx, member);
  if (!next) return [{ t: 'text', bold: true, text: '今日の計画はすべて終わりました。おつかれさまでした。' }];
  const doing = next.col === 'doing';
  return [
    { t: 'text', bold: true, text: `${doing ? '続き' : '次'}: ${label(next)}` },
    { t: 'list', items: threeLines(next) },
    {
      t: 'actions',
      actions: [
        doing ? { id: `done:${next.id}`, label: '終わった', primary: true } : { id: `start:${next.id}`, label: '着手する', primary: true },
        { id: `skip:${next.id}`, label: '今は無理' },
      ],
    },
  ];
}

export async function sendNext(ctx: Ctx, member: Member, prefix?: string): Promise<void> {
  const blocks = nextBlocks(ctx, member);
  if (prefix) blocks.unshift({ t: 'text', text: prefix });
  await notify(ctx, member, { kind: 'next', blocks });
}

async function tryPull(ctx: Ctx, member: Member): Promise<void> {
  try {
    await pullMember(ctx, member);
  } catch (e) {
    ctx.log(`Linear の取り込みに失敗(台帳の内容で続行): ${member.name}`, e);
  }
}

/** 朝: 計画を作って DM する。 */
export async function morning(ctx: Ctx, member: Member): Promise<void> {
  await tryPull(ctx, member);
  const view = await buildPlan(ctx, member);
  await notify(ctx, member, planDm(ctx, member, view, 'morning', 'おはようございます。'));
}

/** 計画が崩れたとき: 本人の操作をきっかけに1回だけ組み直す。 */
export async function replan(ctx: Ctx, member: Member): Promise<void> {
  await tryPull(ctx, member);
  const view = await buildPlan(ctx, member);
  await notify(ctx, member, planDm(ctx, member, view, 'reply', '計画を組み直しました。'));
}

export async function acceptPlan(ctx: Ctx, member: Member): Promise<void> {
  const plan = getPlan(ctx, member.id, today(ctx, member));
  if (plan) update(ctx.db, 'plans', { id: plan.id }, { status: 'accepted' });
  await sendNext(ctx, member, '了解です。この順番で進めましょう。');
}

export async function swapMenu(ctx: Ctx, member: Member): Promise<void> {
  const view = planView(ctx, member);
  const open = view?.items.filter((x) => x.item.outcome === null && x.task.col !== 'done') ?? [];
  if (!open.length) return notify(ctx, member, { kind: 'reply', blocks: [{ t: 'text', text: '入れ替えられるタスクがありません。' }] });
  await notify(ctx, member, {
    kind: 'reply',
    blocks: [
      { t: 'text', text: '外したいものを選んでください。空いた分は次の候補で埋めます。' },
      { t: 'actions', actions: open.map((x) => ({ id: `swapout:${x.task.id}`, label: `${x.task.key ?? x.task.title.slice(0, 16)} を外す` })) },
    ],
  });
}

export async function swapOut(ctx: Ctx, member: Member, taskId: string): Promise<void> {
  const task = mustOwn(ctx, member, taskId);
  const view = planView(ctx, member);
  if (!view) throw new UserError('今日の計画がまだありません。');
  setOutcome(ctx, member.id, view.plan.date, task.id, 'swapped');
  logEvent(ctx, member.id, task.id, 'swapped_out');
  const after = planView(ctx, member)!;
  const inPlan = new Set(after.items.map((x) => x.task.id));
  const room = after.plan.capacity_min - after.plannedMin;
  const candidate = ranked(ctx, member).find((r) => !inPlan.has(r.task.id) && r.estMin <= room);
  if (candidate) {
    await ensureSummaries(ctx, [candidate], view.plan.date);
    insert(ctx.db, 'plan_items', { plan_id: view.plan.id, task_id: candidate.task.id, position: after.items.length, est_min: candidate.estMin });
  }
  await notify(ctx, member, planDm(ctx, member, planView(ctx, member)!, 'reply', `${label(task)} を外しました。`));
}

/* ---------- カードの操作 ---------- */

function mustOwn(ctx: Ctx, member: Member, ref: string): Task {
  const task = findOwnTask(ctx, member, ref);
  if (!task) throw new UserError(`タスクが見つかりません: ${ref}`);
  return task;
}

function doingCount(ctx: Ctx, member: Member): number {
  return activeTasks(ctx, member.id).filter((t) => displayCol(t) === 'doing').length;
}

async function setColumn(ctx: Ctx, task: Task, col: Column): Promise<Task> {
  const now = iso(ctx.now());
  const patch: Partial<Task> = { last_activity_at: now, hold: null };
  if (col === 'waiting' && task.linear_team_id && !(await stateForColumn(ctx, task.linear_team_id, 'waiting'))) {
    // チームに「レビュー中」に当たるステータスがない。Linear は変えず、台帳側だけで待ちにする
    patch.hold = 'blocked';
  } else {
    const pushed = await pushColumn(ctx, task, col);
    patch.col = col;
    if (pushed) {
      patch.linear_state_id = pushed.stateId;
      patch.linear_state_name = pushed.stateName;
    }
    if (col === 'doing' && !task.started_at) patch.started_at = now;
    if (col === 'done') patch.done_at = now;
    if (col !== 'done') patch.done_at = null;
  }
  return patchTask(ctx, task.id, patch);
}

export interface OpResult {
  task: Task;
  warning?: string;
}

export async function startTask(ctx: Ctx, member: Member, ref: string): Promise<OpResult> {
  let task = mustOwn(ctx, member, ref);
  if (task.confidence === 'candidate') task = acceptCandidate(ctx, member, task.id);
  task = await setColumn(ctx, task, 'doing');
  logEvent(ctx, member.id, task.id, 'started');
  const n = doingCount(ctx, member);
  const warning = n > ctx.cfg.wipLimit
    ? `進行中が${n}件になりました(上限${ctx.cfg.wipLimit}件)。1件終えてから次に進むのがおすすめです。`
    : undefined;
  return { task, warning };
}

/**
 * 完了報告。DM・ボタン・カードを「完了」に動かす操作はすべてここを通る。
 * announce が true なら、保存済みの次の1件を3行で返す(AI は呼ばない)。
 */
export async function completeTask(ctx: Ctx, member: Member, ref: string, announce: boolean): Promise<OpResult> {
  let task = mustOwn(ctx, member, ref);
  if (task.col !== 'done') {
    const viaLinear = !!task.linear_id;
    task = await setColumn(ctx, task, 'done');
    task = patchTask(ctx, task.id, { suggest_done: 0, confidence: 'confirmed' });
    setOutcome(ctx, member.id, today(ctx, member), task.id, 'done');
    logEvent(ctx, member.id, task.id, 'done');
    if (announce) await sendNext(ctx, member, `${label(task)} を完了にしました。${viaLinear ? 'Linear も更新済みです。' : ''}`);
  } else if (announce) {
    await sendNext(ctx, member, `${label(task)} はすでに完了になっています。`);
  }
  return { task };
}

/** 「今は無理」「別のタスクにする」: 今日は見送って次を出す。 */
export async function skipTask(ctx: Ctx, member: Member, ref: string): Promise<void> {
  const task = mustOwn(ctx, member, ref);
  const date = today(ctx, member);
  const plan = getPlan(ctx, member.id, date);
  if (plan) {
    insert(ctx.db, 'plan_items', { plan_id: plan.id, task_id: task.id, position: 99, est_min: estimateMin(task, member.estimate_bias) }, true);
    setOutcome(ctx, member.id, date, task.id, 'skipped');
  }
  logEvent(ctx, member.id, task.id, 'skipped');
  await sendNext(ctx, member, `${label(task)} は今日は見送ります。`);
}

/** カンバンでカードを動かす。Linear への反映が失敗したら台帳は変えない(Linear が正)。 */
export async function moveCard(ctx: Ctx, member: Member, ref: string, to: Column): Promise<OpResult> {
  const task = mustOwn(ctx, member, ref);
  if (displayCol(task) === to) return { task };
  if (to === 'inbox') throw new UserError('受信箱には戻せません。不要な依頼は「却下」してください。');
  if (to === 'done') return completeTask(ctx, member, task.id, true);
  if (to === 'doing') return startTask(ctx, member, task.id);
  const base = task.confidence === 'candidate' ? acceptCandidate(ctx, member, task.id) : task;
  const moved = await setColumn(ctx, base, to);
  logEvent(ctx, member.id, task.id, 'moved', { to });
  return { task: moved };
}

/* ---------- 受信箱(Slack・Gmail 由来の候補) ---------- */

export function acceptCandidate(ctx: Ctx, member: Member, ref: string): Task {
  const task = mustOwn(ctx, member, ref);
  logEvent(ctx, member.id, task.id, 'accepted');
  return patchTask(ctx, task.id, { confidence: 'confirmed', col: task.col === 'inbox' ? 'todo' : task.col, last_activity_at: iso(ctx.now()) });
}

export function rejectCandidate(ctx: Ctx, member: Member, ref: string): Task {
  const task = mustOwn(ctx, member, ref);
  if (task.linear_id) throw new UserError('Linear のチケットは却下できません。Linear 側で担当を外してください。');
  // 却下の記録は検出の見直しに使う
  logEvent(ctx, member.id, task.id, 'rejected', { source: task.source, kind: task.kind });
  return patchTask(ctx, task.id, { dismissed_at: iso(ctx.now()) });
}

/** 「Linear に起票する」: このときだけ Slack・Gmail 由来のカードをチケットにする。 */
export async function fileToLinear(ctx: Ctx, member: Member, ref: string): Promise<Task> {
  const task = mustOwn(ctx, member, ref);
  if (task.linear_id) throw new UserError('すでに Linear のチケットです。');
  if (!member.linear_user_id) throw new UserError('Linear のアカウントが紐づいていません。');
  const teamId = await ctx.linear.defaultTeamId(member.linear_user_id);
  if (!teamId) throw new UserError('起票先の Linear チームが見つかりません。');
  const description = [
    task.requester_name ? `依頼者: ${task.requester_name}` : null,
    task.url ? `元の依頼: ${task.url}` : null,
    '',
    '(chukan の受信箱から起票)',
  ].filter((l) => l !== null).join('\n');
  const issue = await ctx.linear.createIssue({ teamId, title: task.title, description, assigneeId: member.linear_user_id });
  if (task.url) insert(ctx.db, 'task_links', { task_id: task.id, url: task.url, source: task.source, requester_name: task.requester_name, at: iso(ctx.now()) }, true);
  patchTask(ctx, task.id, { linear_id: issue.id, confidence: 'confirmed' });
  logEvent(ctx, member.id, task.id, 'filed', { key: issue.identifier });
  return upsertIssue(ctx, issue) ?? getTask(ctx, task.id)!;
}

export function unhold(ctx: Ctx, member: Member, ref: string): Task {
  const task = mustOwn(ctx, member, ref);
  return patchTask(ctx, task.id, { hold: null, last_activity_at: iso(ctx.now()) });
}

/* ---------- 夕方 ---------- */

/** 夕方: Linear の状態から完了を判定し、残ったものだけ理由を聞く。見積のズレも補正する。 */
export async function evening(ctx: Ctx, member: Member): Promise<void> {
  await tryPull(ctx, member);
  const view = planView(ctx, member);
  const items = view?.items ?? [];
  const date = today(ctx, member);
  for (const x of items) if (x.task.col === 'done' && x.item.outcome === null) setOutcome(ctx, member.id, date, x.task.id, 'done');

  const done = items.filter((x) => x.task.col === 'done');
  const open = items.filter((x) => x.task.col !== 'done' && x.item.outcome === null);

  // 学習: 今日着手して今日終えたものの 実績÷見積
  const ratios = done
    .filter((x) => x.task.started_at && x.task.done_at && localDate(new Date(x.task.started_at), member.tz) === date)
    .map((x) => ({ actual: hoursBetween(x.task.started_at!, new Date(x.task.done_at!)) * 60, est: Math.max(5, x.item.est_min / member.estimate_bias) }))
    // 数分で閉じたものは、着手の記録が遅れただけの可能性が高いので学習に使わない
    .filter((r) => r.actual >= 5)
    .map((r) => r.actual / r.est);
  const bias = nextBias(member.estimate_bias, ratios);
  if (bias !== member.estimate_bias) update(ctx.db, 'members', { id: member.id }, { estimate_bias: bias });

  const blocks: DmBlock[] = [{
    t: 'text', bold: true,
    text: open.length
      ? `今日の振り返りです。${done.length}件完了、${open.length}件が残っています`
      : `今日の振り返りです。${done.length}件完了しました。おつかれさまでした。`,
  }];
  for (const x of open) {
    blocks.push({ t: 'text', text: `${label(x.task)} はどうなりましたか?` });
    blocks.push({
      t: 'actions',
      actions: [
        { id: `ev:${x.task.id}:done`, label: '終わった' },
        { id: `ev:${x.task.id}:interrupted`, label: '割り込みで未着手' },
        { id: `ev:${x.task.id}:misestimate`, label: '見積が違った' },
        { id: `ev:${x.task.id}:blocked`, label: 'ブロックされた' },
      ],
    });
  }
  const stale = staleInbox(ctx, member);
  if (stale.length) {
    blocks.push({ t: 'text', tone: 'warn', text: '受信箱で止まっている依頼:' });
    blocks.push({ t: 'list', items: stale.map((s) => `${s.task.requester_name ?? '依頼者'}さん「${s.task.title}」· ${fmtWait(s.hours)}待ち`) });
  }
  if (open.length) blocks.push({ t: 'text', tone: 'muted', text: '残りは明日の計画に回します。' });
  await notify(ctx, member, { kind: 'evening', blocks });
  logEvent(ctx, member.id, null, 'evening', { done: done.length, open: open.length, bias });
}

export async function answerEvening(ctx: Ctx, member: Member, ref: string, outcome: Outcome): Promise<void> {
  const task = mustOwn(ctx, member, ref);
  let text: string;
  if (outcome === 'done') {
    await completeTask(ctx, member, task.id, false);
    text = `${label(task)} を完了にしました。`;
  } else {
    setOutcome(ctx, member.id, today(ctx, member), task.id, outcome);
    logEvent(ctx, member.id, task.id, 'not_done', { reason: outcome });
    if (outcome === 'blocked') {
      patchTask(ctx, task.id, { hold: 'blocked' });
      text = `${label(task)} をブロック中として「待ち」に移しました。解消したらボードで戻してください。`;
    } else if (outcome === 'misestimate') {
      const bias = Math.min(2, Math.round(member.estimate_bias * 1.1 * 100) / 100);
      update(ctx.db, 'members', { id: member.id }, { estimate_bias: bias });
      text = `記録しました。今後の見積を少し長めに取ります。${label(task)} は明日の計画に回します。`;
    } else {
      text = `記録しました。${label(task)} は明日の計画に回します。`;
    }
  }
  await notify(ctx, member, { kind: 'reply', blocks: [{ t: 'text', text }] });
}

export function wipCount(ctx: Ctx, member: Member): number {
  return doingCount(ctx, member);
}

export function linkedUrls(ctx: Ctx, taskId: string): string[] {
  return all<{ url: string }>(ctx.db, 'SELECT url FROM task_links WHERE task_id=?', taskId).map((r) => r.url);
}

export function memberFresh(ctx: Ctx, id: string): Member {
  return get<Member>(ctx.db, 'SELECT * FROM members WHERE id=?', id)!;
}
