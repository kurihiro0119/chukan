import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';

export type Kind = 'impl' | 'review' | 'reply' | 'decision';
export type Source = 'linear' | 'slack' | 'gmail';
/** カンバンの列。todo は「今日やる」列で、今日の印は計画(plan_items)側に持つ。 */
export type Column = 'inbox' | 'todo' | 'doing' | 'waiting' | 'done';
export type StateType = 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled';
export type Outcome = 'done' | 'interrupted' | 'misestimate' | 'blocked' | 'skipped' | 'swapped';

export interface Member {
  id: string;
  name: string;
  email: string;
  tz: string;
  role: 'member' | 'admin';
  linear_user_id: string | null;
  slack_user_id: string | null;
  slack_user_token: string | null;
  google_refresh_token: string | null;
  gmail_enabled: number;
  gmail_checked_at: string | null;
  estimate_bias: number;
  active: number;
}

export interface Task {
  id: string;
  owner_id: string;
  kind: Kind;
  title: string;
  source: Source;
  source_ref: string;
  key: string | null;
  url: string | null;
  requester_name: string | null;
  requester_id: string | null;
  col: Column;
  confidence: 'candidate' | 'confirmed';
  hold: 'blocked' | null;
  due_date: string | null;
  /** Linear と同じ: 0 なし, 1 緊急, 2 高, 3 中, 4 低 */
  priority: number;
  estimate_min: number | null;
  estimate_src: 'linear' | 'ai' | null;
  linear_id: string | null;
  linear_team_id: string | null;
  linear_state_id: string | null;
  linear_state_name: string | null;
  waiting_since: string | null;
  last_activity_at: string;
  started_at: string | null;
  done_at: string | null;
  sum_what: string | null;
  sum_why: string | null;
  sum_done: string | null;
  suggest_done: number;
  dismissed_at: string | null;
  archived_at: string | null;
  excerpt: string | null;
  created_at: string;
  updated_at: string;
}

export interface Plan {
  id: number;
  member_id: string;
  date: string;
  free_min: number;
  capacity_min: number;
  status: 'proposed' | 'accepted';
  created_at: string;
}

export interface PlanItem {
  plan_id: number;
  task_id: string;
  position: number;
  est_min: number;
  outcome: Outcome | null;
}

/* ---------- DM(Slack でも Web でも同じ形で表示する) ---------- */

export interface DmAction {
  id: string;
  label: string;
  primary?: boolean;
}
export type DmBlock =
  | { t: 'text'; text: string; bold?: boolean; tone?: 'warn' | 'muted' }
  | { t: 'list'; items: string[] }
  | { t: 'link'; url: string; label: string }
  | { t: 'actions'; actions: DmAction[] };
export interface Dm {
  kind: 'morning' | 'next' | 'evening' | 'reply';
  blocks: DmBlock[];
}

/* ---------- 外部サービスの口(ポート) ---------- */

export interface LinearState {
  id: string;
  name: string;
  type: StateType;
  position: number;
}
export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  assigneeId: string | null;
  teamId: string;
  state: { id: string; name: string; type: StateType };
  creator: { id: string; name: string } | null;
  labels: string[];
  links: string[];
}
export interface LinearPort {
  resolveUserId(email: string): Promise<string | null>;
  listAssignedIssues(userId: string): Promise<LinearIssue[]>;
  getIssue(id: string): Promise<LinearIssue | null>;
  listStates(teamId: string): Promise<LinearState[]>;
  setState(issueId: string, stateId: string): Promise<void>;
  createIssue(input: { teamId: string; title: string; description: string; assigneeId: string }): Promise<LinearIssue>;
  defaultTeamId(userId: string): Promise<string | null>;
}

export interface ChatPort {
  send(member: Member, dm: Dm): Promise<void>;
}

export interface Interval {
  start: Date;
  end: Date;
}
export interface CalendarPort {
  busy(member: Member, from: Date, to: Date): Promise<Interval[]>;
}

export interface SummaryInput {
  id: string;
  kind: Kind;
  title: string;
  requester: string | null;
  reasons: string[];
  excerpt: string | null;
  needEstimate: boolean;
}
export interface SummaryOutput {
  what: string;
  why: string;
  done: string;
  estimate_min: number | null;
}
export interface ClassifyInput {
  id: string;
  source: Source;
  sender: string;
  text: string;
}
export interface ClassifyOutput {
  is_request: boolean;
  kind: Kind;
  title: string;
  due_date: string | null;
}
export interface LlmPort {
  summarize(items: SummaryInput[], today: string): Promise<Map<string, SummaryOutput>>;
  classify(items: ClassifyInput[], today: string): Promise<Map<string, ClassifyOutput>>;
}

/** Slack・Gmail から届いた、依頼かもしれない1通。 */
export interface RawInput {
  source: 'slack' | 'gmail';
  ref: string;
  thread_ref: string | null;
  channel_label: string;
  sender_name: string;
  sender_id: string | null;
  text: string;
  url: string | null;
  received_at: string;
  manual?: boolean;
}

export interface MailPort {
  fetchNew(member: Member, since: Date): Promise<RawInput[]>;
  /** 指定スレッドに本人の返信が since より後にあるか。 */
  hasReplied(member: Member, threadRef: string, since: Date): Promise<boolean>;
}

export interface Ctx {
  db: DatabaseSync;
  cfg: Config;
  linear: LinearPort;
  chat: ChatPort;
  calendar: CalendarPort;
  mail: MailPort | null;
  llm: LlmPort | null;
  now(): Date;
  log(msg: string, extra?: unknown): void;
}
