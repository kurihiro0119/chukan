import { FakeLinear } from './adapters/linear-fake.ts';
import { GoogleClient, LocalCalendar } from './adapters/google.ts';
import { LinearClient } from './adapters/linear.ts';
import { ClaudeLlm } from './adapters/llm.ts';
import { NoChat, SlackChat } from './adapters/slack.ts';
import { loadConfig } from './config.ts';
import { insert, openDb, update } from './db.ts';
import { listMembers } from './ledger.ts';
import { startScheduler } from './scheduler.ts';
import { seedDemo } from './seed.ts';
import { createApp } from './server.ts';
import { localDate, zonedToUtc } from './time.ts';
import type { Ctx, LlmPort } from './types.ts';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const log = (msg: string, extra?: unknown): void => {
  console.error(`[${new Date().toISOString()}] ${msg}`, extra instanceof Error ? extra.message : (extra ?? ''));
};

/* メンバーの登録: node src/main.ts member add <名前> <メール> [admin] [タイムゾーン] */
if (process.argv[2] === 'member') {
  const [, , , op, name, email, role, tz] = process.argv;
  if (op === 'add' && name && email && cfg.allowedDomain && !email.toLowerCase().endsWith('@' + cfg.allowedDomain)) {
    console.error(`${email} は ${cfg.allowedDomain} のアドレスではありません。`);
    process.exit(1);
  } else if (op === 'add' && name && email) {
    insert(db, 'members', { id: email.split('@')[0]!.toLowerCase(), name, email, role: role === 'admin' ? 'admin' : 'member', tz: tz ?? 'Asia/Tokyo' });
    console.log(`登録しました: ${name} <${email}>`);
  } else if (op === 'list') {
    console.table(db.prepare('SELECT id, name, email, role, tz FROM members WHERE active=1').all());
  } else {
    console.log('使い方: node src/main.ts member add <名前> <メール> [admin|member] [タイムゾーン]\n        node src/main.ts member list');
  }
  process.exit(0);
}

const fake = cfg.demo || !cfg.linearApiKey ? new FakeLinear() : null;
if (!cfg.demo && !cfg.linearApiKey) log('LINEAR_API_KEY が未設定です。Linear とは同期しません(台帳だけで動きます)。');

let llm: LlmPort | null = null;
if (cfg.llmEnabled) {
  try {
    llm = new ClaudeLlm(cfg.model);
  } catch (e) {
    log('AI を使えません(定型文とルールで代用します)。`ant auth login` か ANTHROPIC_API_KEY を設定してください。', e);
  }
}

const slack = cfg.slackBotToken ? new SlackChat(db, cfg.slackBotToken) : undefined;
const google = cfg.googleClientId && cfg.googleClientSecret
  ? new GoogleClient(db, { clientId: cfg.googleClientId, clientSecret: cfg.googleClientSecret, secret: cfg.secret, gmailLabel: cfg.gmailLabel })
  : null;

// デモは「今日の朝9時」から始める(夜や休日に起動しても計画が見えるように)
let clockOffset = 0;
if (cfg.demo) {
  const real = new Date();
  clockOffset = zonedToUtc(localDate(real, 'Asia/Tokyo'), '09:00', 'Asia/Tokyo').getTime() - real.getTime();
}

const ctx: Ctx = {
  db, cfg, llm, log,
  linear: fake ?? new LinearClient(cfg.linearApiKey!),
  chat: slack ?? new NoChat(),
  calendar: google ?? new LocalCalendar(db),
  mail: google,
  now: () => new Date(Date.now() + clockOffset),
};

if (cfg.demo && fake) {
  fake.now = ctx.now;
  await seedDemo(ctx, fake);
} else {
  for (const m of listMembers(ctx)) {
    if (m.linear_user_id) continue;
    try {
      const id = await ctx.linear.resolveUserId(m.email);
      if (id) update(db, 'members', { id: m.id }, { linear_user_id: id });
      else log(`Linear に ${m.email} のユーザーが見つかりません`);
    } catch (e) {
      log('Linear のユーザー照合に失敗', e);
    }
  }
  if (!listMembers(ctx).length) log('メンバーがいません。`node src/main.ts member add <名前> <メール> admin` で登録してください。');
  startScheduler(ctx);
}

createApp(ctx, { slack, fakeLinear: fake ?? undefined }).listen(cfg.port, () => {
  console.log(`chukan: ${cfg.baseUrl}${cfg.demo ? ' (デモ)' : ''}`);
});
