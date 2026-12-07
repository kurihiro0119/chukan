import { FakeLinear } from '../src/adapters/linear-fake.ts';
import { LocalCalendar } from '../src/adapters/google.ts';
import { loadConfig } from '../src/config.ts';
import { all, insert, openDb } from '../src/db.ts';
import { getMember } from '../src/ledger.ts';
import type { Ctx, Dm, LlmPort, Member, Task } from '../src/types.ts';

export interface World {
  ctx: Ctx;
  linear: FakeLinear;
  sent: { to: string; dm: Dm }[];
  clock: { now: Date };
  me(): Member;
  task(key: string): Task;
  /** 最後に送った DM の文字をつなげたもの */
  lastText(): string;
}

/** 2026-12-07(月)9:00 JST に始まる、メモリ上の世界。 */
export function world(opts: { llm?: LlmPort } = {}): World {
  const cfg = loadConfig({ CHUKAN_SECRET: 'test-secret', DB_PATH: ':memory:', CHUKAN_LLM: 'off' });
  const db = openDb(':memory:');
  const linear = new FakeLinear();
  const clock = { now: new Date('2026-12-07T00:00:00Z') };
  const sent: { to: string; dm: Dm }[] = [];
  linear.now = () => clock.now;
  const ctx: Ctx = {
    db, cfg, linear, llm: opts.llm ?? null, mail: null,
    calendar: new LocalCalendar(db),
    chat: { send: async (m, dm) => void sent.push({ to: m.id, dm }) },
    now: () => clock.now,
    log: () => {},
  };
  for (const [id, name, role] of [['ito', '伊藤', 'admin'], ['yamamoto', '山本', 'member']] as const) {
    insert(db, 'members', { id, name, email: `${id}@example.com`, role, linear_user_id: `u-${id}`, slack_user_id: `U${id.toUpperCase()}`, slack_user_token: 'x' });
  }
  return {
    ctx, linear, sent, clock,
    me: () => getMember(ctx, 'ito')!,
    task: (key) => all<Task>(db, 'SELECT * FROM tasks WHERE key=?', key)[0]!,
    lastText: () => sent.at(-1)!.dm.blocks.map((b) => (b.t === 'text' ? b.text : b.t === 'list' ? b.items.join('\n') : b.t === 'actions' ? b.actions.map((a) => a.id).join(' ') : '')).join('\n'),
  };
}

export const hoursAgo = (w: World, h: number): string => new Date(w.clock.now.getTime() - h * 3600_000).toISOString();
