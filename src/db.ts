import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS members(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
  tz TEXT NOT NULL DEFAULT 'Asia/Tokyo', role TEXT NOT NULL DEFAULT 'member',
  linear_user_id TEXT, slack_user_id TEXT, slack_user_token TEXT,
  google_refresh_token TEXT, gmail_enabled INTEGER NOT NULL DEFAULT 0, gmail_checked_at TEXT,
  estimate_bias REAL NOT NULL DEFAULT 1.0, active INTEGER NOT NULL DEFAULT 1
);
-- 統合タスク台帳。Linear 由来の行は Linear の写しで、食い違ったら Linear が正。
CREATE TABLE IF NOT EXISTS tasks(
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL, title TEXT NOT NULL,
  source TEXT NOT NULL, source_ref TEXT NOT NULL, key TEXT, url TEXT,
  requester_name TEXT, requester_id TEXT,
  col TEXT NOT NULL, confidence TEXT NOT NULL DEFAULT 'confirmed', hold TEXT,
  due_date TEXT, priority INTEGER NOT NULL DEFAULT 0, estimate_min INTEGER, estimate_src TEXT,
  linear_id TEXT, linear_team_id TEXT, linear_state_id TEXT, linear_state_name TEXT,
  waiting_since TEXT, last_activity_at TEXT NOT NULL, started_at TEXT, done_at TEXT,
  sum_what TEXT, sum_why TEXT, sum_done TEXT,
  suggest_done INTEGER NOT NULL DEFAULT 0, dismissed_at TEXT, archived_at TEXT, excerpt TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(owner_id, source, source_ref)
);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_linear ON tasks(linear_id) WHERE linear_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_owner ON tasks(owner_id, col);
-- 既存カードに紐づけた、同じ依頼の別の出所(重複の整理)
CREATE TABLE IF NOT EXISTS task_links(
  task_id TEXT NOT NULL, url TEXT NOT NULL, source TEXT, requester_name TEXT, at TEXT NOT NULL,
  PRIMARY KEY(task_id, url)
);
CREATE TABLE IF NOT EXISTS plans(
  id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, date TEXT NOT NULL,
  free_min INTEGER NOT NULL, capacity_min INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'proposed',
  created_at TEXT NOT NULL, UNIQUE(member_id, date)
);
CREATE TABLE IF NOT EXISTS plan_items(
  plan_id INTEGER NOT NULL, task_id TEXT NOT NULL, position INTEGER NOT NULL,
  est_min INTEGER NOT NULL, outcome TEXT, PRIMARY KEY(plan_id, task_id)
);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, direction TEXT NOT NULL,
  kind TEXT NOT NULL, body TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT, task_id TEXT, type TEXT NOT NULL, data TEXT, at TEXT NOT NULL
);
-- 自分が Linear に書いた変更。Webhook で戻ってきたら無視する(ループ防止)。
CREATE TABLE IF NOT EXISTS sync_echo(linear_id TEXT NOT NULL, state_id TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS team_states(
  state_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, position REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS job_runs(member_id TEXT NOT NULL, job TEXT NOT NULL, slot TEXT NOT NULL, PRIMARY KEY(member_id, job, slot));
CREATE TABLE IF NOT EXISTS raw_messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL,
  thread_ref TEXT, channel_label TEXT NOT NULL, sender_name TEXT NOT NULL, sender_id TEXT,
  text TEXT NOT NULL, url TEXT, received_at TEXT NOT NULL, manual INTEGER NOT NULL DEFAULT 0, processed_at TEXT,
  UNIQUE(member_id, source, ref)
);
CREATE TABLE IF NOT EXISTS thread_participation(member_id TEXT NOT NULL, thread_ref TEXT NOT NULL, PRIMARY KEY(member_id, thread_ref));
CREATE TABLE IF NOT EXISTS busy_blocks(member_id TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

type Val = string | number | bigint | null | Uint8Array;
const v = (x: unknown): Val => (x === undefined ? null : typeof x === 'boolean' ? (x ? 1 : 0) : (x as Val));

export function all<T>(db: DatabaseSync, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...params.map(v)) as T[];
}
export function get<T>(db: DatabaseSync, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...params.map(v)) as T | undefined;
}
export function run(db: DatabaseSync, sql: string, ...params: unknown[]): number {
  return Number(db.prepare(sql).run(...params.map(v)).lastInsertRowid);
}
export function insert(db: DatabaseSync, table: string, row: object, orIgnore = false): number {
  const keys = Object.keys(row);
  const sql = `INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`;
  return run(db, sql, ...Object.values(row));
}
export function update(db: DatabaseSync, table: string, where: Record<string, unknown>, patch: object): void {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const wk = Object.keys(where);
  const sql = `UPDATE ${table} SET ${keys.map((k) => `${k}=?`).join(',')} WHERE ${wk.map((k) => `${k}=?`).join(' AND ')}`;
  run(db, sql, ...Object.values(patch), ...Object.values(where));
}
