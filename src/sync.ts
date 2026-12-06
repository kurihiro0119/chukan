/**
 * Linear と台帳の同期(設計 6章)。
 * - カード → Linear: pushColumn
 * - Linear → カード: upsertIssue(定期取得と Webhook の両方から呼ぶ)
 * - 食い違いは Linear を正とする
 */
import { all, get, insert, run } from './db.ts';
import { iso, logEvent, memberBy, newTask, patchTask, setOutcome } from './ledger.ts';
import { localDate } from './time.ts';
import type { Column, Ctx, Kind, LinearIssue, LinearState, Member, StateType, Task } from './types.ts';

const ECHO_TTL_MS = 2 * 60 * 1000;
const REVIEW_KIND = /レビュー|review/i;

/** Linear のステータスをカンバンの列にする。名前ではなく種別で対応づける。 */
export function columnFor(type: StateType, name: string, reviewPattern: RegExp): Column | null {
  switch (type) {
    case 'completed': return 'done';
    case 'canceled': return null;
    // In Progress と In Review はどちらも started 種別なので、ここだけ名前で分ける
    case 'started': return reviewPattern.test(name) ? 'waiting' : 'doing';
    default: return 'todo';
  }
}

async function teamStates(ctx: Ctx, teamId: string): Promise<LinearState[]> {
  let rows = all<LinearState & { state_id: string }>(ctx.db, 'SELECT state_id id, name, type, position FROM team_states WHERE team_id=? ORDER BY position', teamId);
  if (!rows.length) {
    const states = await ctx.linear.listStates(teamId);
    for (const s of states) run(ctx.db, 'INSERT OR REPLACE INTO team_states(state_id, team_id, name, type, position) VALUES(?,?,?,?,?)', s.id, teamId, s.name, s.type, s.position);
    rows = states.slice().sort((a, b) => a.position - b.position) as typeof rows;
  }
  return rows;
}

/** 列に対応する Linear のステータス。対応がなければ null(台帳側だけで持つ)。 */
export async function stateForColumn(ctx: Ctx, teamId: string, col: Column): Promise<LinearState | null> {
  const states = await teamStates(ctx, teamId);
  const pick = (f: (s: LinearState) => boolean): LinearState | null => states.find(f) ?? null;
  const isReview = (s: LinearState): boolean => ctx.cfg.reviewStatePattern.test(s.name);
  switch (col) {
    case 'done': return pick((s) => s.type === 'completed');
    case 'doing': return pick((s) => s.type === 'started' && !isReview(s));
    case 'waiting': return pick((s) => s.type === 'started' && isReview(s));
    case 'todo': return pick((s) => s.type === 'unstarted');
    default: return null;
  }
}

/** カードの移動を Linear に書く。Slack・Gmail 由来で未起票のカードには何もしない。 */
export async function pushColumn(ctx: Ctx, task: Task, col: Column): Promise<{ stateId: string; stateName: string } | null> {
  if (!task.linear_id || !task.linear_team_id) return null;
  const state = await stateForColumn(ctx, task.linear_team_id, col);
  if (!state || state.id === task.linear_state_id) return null;
  insert(ctx.db, 'sync_echo', { linear_id: task.linear_id, state_id: state.id, expires_at: iso(new Date(ctx.now().getTime() + ECHO_TTL_MS)) });
  try {
    await ctx.linear.setState(task.linear_id, state.id);
  } catch (e) {
    run(ctx.db, 'DELETE FROM sync_echo WHERE linear_id=? AND state_id=?', task.linear_id, state.id);
    throw e;
  }
  return { stateId: state.id, stateName: state.name };
}

function kindOf(issue: LinearIssue): Kind {
  return issue.labels.some((l) => REVIEW_KIND.test(l)) || REVIEW_KIND.test(issue.title) ? 'review' : 'impl';
}

/** Linear のチケット1件を台帳に写す。列が変わったら時刻と計画の実績も合わせる。 */
export function upsertIssue(ctx: Ctx, issue: LinearIssue): Task | null {
  const existing = get<Task>(ctx.db, 'SELECT * FROM tasks WHERE linear_id=?', issue.id);
  const owner = memberBy(ctx, 'linear_user_id', issue.assigneeId);
  const col = columnFor(issue.state.type, issue.state.name, ctx.cfg.reviewStatePattern);
  const now = iso(ctx.now());

  if (!owner || col === null) {
    // 担当が外れた、または取り消された
    if (existing && !existing.archived_at) patchTask(ctx, existing.id, { archived_at: now });
    return null;
  }

  const kind = kindOf(issue);
  const fromLinear: Partial<Task> = {
    owner_id: owner.id,
    title: issue.title,
    key: issue.identifier,
    url: issue.url,
    priority: issue.priority,
    due_date: issue.dueDate,
    linear_team_id: issue.teamId,
    linear_state_id: issue.state.id,
    linear_state_name: issue.state.name,
    excerpt: issue.description?.slice(0, 1500) ?? null,
    archived_at: null,
  };
  if (issue.estimate !== null) {
    fromLinear.estimate_min = Math.round(issue.estimate * ctx.cfg.pointMin);
    fromLinear.estimate_src = 'linear';
  }

  let task: Task;
  if (!existing) {
    const requester = kind === 'review' && issue.creator && issue.creator.id !== issue.assigneeId ? issue.creator : null;
    task = newTask(ctx, {
      ...fromLinear,
      owner_id: owner.id, kind, title: issue.title, source: 'linear', source_ref: issue.id, linear_id: issue.id, col,
      requester_name: requester?.name ?? null,
      requester_id: requester ? (memberBy(ctx, 'linear_user_id', requester.id)?.id ?? null) : null,
      waiting_since: requester ? issue.updatedAt : null,
      last_activity_at: issue.updatedAt,
      started_at: issue.startedAt,
      done_at: issue.completedAt,
    });
  } else {
    if (existing.estimate_src === 'ai' && issue.estimate === null) delete fromLinear.estimate_min;
    const patch: Partial<Task> = { ...fromLinear };
    if (existing.col !== col) {
      patch.col = col;
      patch.last_activity_at = now;
      if (col === 'doing' && !existing.started_at) patch.started_at = issue.startedAt ?? now;
      if (col === 'done') {
        patch.done_at = issue.completedAt ?? now;
        patch.hold = null;
        setOutcome(ctx, owner.id, localDate(ctx.now(), owner.tz), existing.id, 'done');
      }
      if (existing.col === 'done') patch.done_at = null;
      logEvent(ctx, owner.id, existing.id, 'linear_moved', { from: existing.col, to: col });
    }
    // Slack・Gmail から起票したカードは元の種別と依頼者を保つ
    if (existing.source === 'linear') patch.kind = existing.requester_name ? existing.kind : kind;
    task = patchTask(ctx, existing.id, patch);
  }
  for (const url of issue.links) insert(ctx.db, 'task_links', { task_id: task.id, url: normalizeUrl(url), source: 'linear', at: now }, true);
  return task;
}

export function normalizeUrl(url: string): string {
  return url.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
}

/** 本人に割り当てられたチケットをまとめて取り込む(朝・夕・手動同期)。 */
export async function pullMember(ctx: Ctx, member: Member): Promise<void> {
  if (!member.linear_user_id) return;
  const issues = await ctx.linear.listAssignedIssues(member.linear_user_id);
  const seen = new Set<string>();
  for (const issue of issues) {
    seen.add(issue.id);
    upsertIssue(ctx, issue);
  }
  // 一覧に出てこなくなった未完了チケット(担当替え・取り消し)は個別に確かめる
  const open = all<Task>(ctx.db, `SELECT * FROM tasks WHERE owner_id=? AND linear_id IS NOT NULL AND archived_at IS NULL AND col!='done'`, member.id);
  for (const t of open) {
    if (seen.has(t.linear_id!)) continue;
    const issue = await ctx.linear.getIssue(t.linear_id!);
    if (issue) upsertIssue(ctx, issue);
    else patchTask(ctx, t.id, { archived_at: iso(ctx.now()) });
  }
  run(ctx.db, 'INSERT OR REPLACE INTO kv(k, v) VALUES(?, ?)', `synced:${member.id}`, iso(ctx.now()));
}

export interface LinearWebhook {
  action: 'create' | 'update' | 'remove';
  type: string;
  data: { id: string; stateId?: string };
}

/** Linear の Webhook。AI は呼ばない。自分の書き込みが戻ってきた分は無視する。 */
export async function handleLinearWebhook(ctx: Ctx, payload: LinearWebhook): Promise<'ignored' | 'echo' | 'applied'> {
  if (payload.type !== 'Issue' || !payload.data?.id) return 'ignored';
  const id = payload.data.id;
  run(ctx.db, 'DELETE FROM sync_echo WHERE expires_at<?', iso(ctx.now()));
  if (payload.action === 'remove') {
    const t = get<Task>(ctx.db, 'SELECT * FROM tasks WHERE linear_id=?', id);
    if (t) patchTask(ctx, t.id, { archived_at: iso(ctx.now()) });
    return 'applied';
  }
  if (payload.data.stateId) {
    const echo = get<{ rowid: number }>(ctx.db, 'SELECT rowid FROM sync_echo WHERE linear_id=? AND state_id=? LIMIT 1', id, payload.data.stateId);
    if (echo) {
      run(ctx.db, 'DELETE FROM sync_echo WHERE rowid=?', echo.rowid);
      return 'echo';
    }
  }
  // ペイロードではなく最新の状態を取り直す。順序が前後した Webhook でも Linear の今に揃う
  const issue = await ctx.linear.getIssue(id);
  if (issue) upsertIssue(ctx, issue);
  return 'applied';
}

export function lastSynced(ctx: Ctx, memberId: string): string | null {
  return get<{ v: string }>(ctx.db, 'SELECT v FROM kv WHERE k=?', `synced:${memberId}`)?.v ?? null;
}

