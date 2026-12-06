/**
 * Slack・Gmail の依頼検出(設計 7章)。方針は「取りこぼすより、拾いすぎる」。
 * 1. ルールで絞る → 2. AI が判定 → 3. 重複を整理 → 4. 受信箱へ(候補止まり)
 * AI が使えないときは、ルールを通ったものをすべて候補にする。
 */
import { decrypt } from './crypto.ts';
import { all, get, insert, update } from './db.ts';
import { activeTasks, iso, logEvent, memberBy, newTask, patchTask } from './ledger.ts';
import { normalizeUrl } from './sync.ts';
import { localDate } from './time.ts';
import type { ClassifyOutput, Ctx, Kind, Member, RawInput, Task } from './types.ts';

const REQUEST_WORDS = /お願い|ください|下さい|してほし|して欲し|もらえ|いただけ|頂け|確認|レビュー|見て|教えて|返信|対応|至急|までに|期限|承認|判断|review|please|could you|can you|ptal|[?\uFF1F]/i;

/** 本文中の URL。Slack の <url|表示名> 形式にも対応する。 */
export function extractUrls(text: string): string[] {
  const urls = text.match(/https?:\/\/[^\s<>|)」]+/g) ?? [];
  return [...new Set(urls.map(normalizeUrl))];
}

export function looksLikeRequest(text: string): boolean {
  return extractUrls(text).length > 0 || REQUEST_WORDS.test(text);
}

export function guessKind(text: string): Kind {
  if (/\/pull\/\d+|レビュー|review|ptal|見て/i.test(text)) return 'review';
  if (/承認|判断|決めて|どちらに/.test(text)) return 'decision';
  return 'reply';
}

function guessTitle(text: string): string {
  const line = text.replace(/<@[A-Z0-9]+>/g, '').replace(/<(https?:[^|>]+)(\|[^>]*)?>/g, '').replace(/https?:\/\/\S+/g, '')
    .split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '依頼';
  return line.length > 40 ? line.slice(0, 39) + '…' : line;
}

/** ルールによる絞り込みを通ったものだけを保存する。手動追加は無条件で通す。 */
export function ingestRaw(ctx: Ctx, member: Member, input: RawInput): boolean {
  if (!input.manual && !looksLikeRequest(input.text)) return false;
  const row = { member_id: member.id, ...input, manual: input.manual ? 1 : 0 };
  const dup = get<{ id: number; manual: number }>(ctx.db, 'SELECT id, manual FROM raw_messages WHERE member_id=? AND source=? AND ref=?', member.id, input.source, input.ref);
  if (dup) {
    // 後から絵文字やラベルで手動追加された場合は、もう一度処理に回す
    if (input.manual && !dup.manual) update(ctx.db, 'raw_messages', { id: dup.id }, { manual: 1, processed_at: null });
    return false;
  }
  insert(ctx.db, 'raw_messages', row);
  return true;
}

interface RawRow extends Omit<RawInput, 'manual'> {
  id: number;
  manual: number;
}

/** URL が既存のカード(チケット本体、紐づいた PR など)を指していれば、そのカードを返す。 */
function findExisting(ctx: Ctx, member: Member, urls: string[]): Task | undefined {
  for (const url of urls) {
    const key = url.match(/\/issue\/([a-z][a-z0-9]*-\d+)/i)?.[1];
    const hit = get<Task>(
      ctx.db,
      `SELECT t.* FROM tasks t LEFT JOIN task_links l ON l.task_id=t.id
       WHERE t.owner_id=? AND t.archived_at IS NULL AND t.dismissed_at IS NULL AND t.col!='done'
         AND (l.url=? OR (? IS NOT NULL AND upper(t.key)=upper(?))) LIMIT 1`,
      member.id, url, key ?? null, key ?? null,
    );
    if (hit) return hit;
  }
  return undefined;
}

function attach(ctx: Ctx, task: Task, raw: RawRow, urls: string[]): void {
  const now = iso(ctx.now());
  for (const url of [raw.url && normalizeUrl(raw.url), ...urls]) {
    if (url) insert(ctx.db, 'task_links', { task_id: task.id, url, source: raw.source, requester_name: raw.sender_name, at: now }, true);
  }
  const patch: Partial<Task> = { last_activity_at: now };
  if (!task.requester_name) {
    patch.requester_name = raw.sender_name;
    patch.requester_id = memberBy(ctx, 'slack_user_id', raw.sender_id)?.id ?? null;
  }
  if (!task.waiting_since) patch.waiting_since = raw.received_at;
  patchTask(ctx, task.id, patch);
}

/** たまった新着を判定して受信箱に入れる。AI を呼ぶのは1回。戻り値は新しく作ったカードの数。 */
export async function processRaw(ctx: Ctx, member: Member): Promise<number> {
  const rows = all<RawRow>(ctx.db, 'SELECT * FROM raw_messages WHERE member_id=? AND processed_at IS NULL ORDER BY received_at, id', member.id);
  if (!rows.length) return 0;
  const done = (r: RawRow): void => update(ctx.db, 'raw_messages', { id: r.id }, { processed_at: iso(ctx.now()) });

  // 重複の整理(その1): 既存のカードを指しているものは、新しいカードを作らず紐づける
  const fresh: RawRow[] = [];
  for (const r of rows) {
    const urls = extractUrls(r.text);
    const sameThread = get<Task>(ctx.db, 'SELECT * FROM tasks WHERE owner_id=? AND source=? AND source_ref=?', member.id, r.source, r.thread_ref ?? r.ref);
    const existing = sameThread ?? findExisting(ctx, member, urls);
    if (existing) {
      if (!existing.dismissed_at) attach(ctx, existing, r, urls);
      // 完了済みのスレッドに新しい依頼が来たら、候補として受信箱に戻す
      if (existing.col === 'done' && !existing.linear_id && r.received_at > (existing.done_at ?? '')) {
        patchTask(ctx, existing.id, { col: 'inbox', confidence: 'candidate', done_at: null, suggest_done: 0, waiting_since: r.received_at, requester_name: r.sender_name });
      }
      // 候補を手動で追加し直したら確定にする
      if (r.manual && existing.confidence === 'candidate' && !existing.dismissed_at) patchTask(ctx, existing.id, { confidence: 'confirmed', col: 'todo' });
      done(r);
    } else {
      fresh.push(r);
    }
  }

  // AI による判定。手動追加は判定を飛ばして必ずカードにする
  let verdicts = new Map<string, ClassifyOutput>();
  const toJudge = fresh.filter((r) => !r.manual);
  if (ctx.llm && toJudge.length) {
    try {
      verdicts = await ctx.llm.classify(
        toJudge.map((r) => ({ id: String(r.id), source: r.source, sender: r.sender_name, text: r.text })),
        localDate(ctx.now(), member.tz),
      );
    } catch (e) {
      ctx.log('依頼の判定に失敗。ルールを通ったものをすべて候補にします', e);
    }
  }

  let created = 0;
  for (const r of fresh) {
    const v = verdicts.get(String(r.id));
    if (v && !v.is_request && !r.manual) {
      done(r);
      continue;
    }
    const urls = extractUrls(r.text);
    // 重複の整理(その2): 同じ回の中で、同じ URL の依頼が Slack とメールの両方から来た場合
    const twin = findExisting(ctx, member, urls);
    if (twin) {
      attach(ctx, twin, r, urls);
      done(r);
      continue;
    }
    const task = newTask(ctx, {
      owner_id: member.id,
      kind: v?.kind ?? guessKind(r.text),
      title: v?.title || guessTitle(r.text),
      source: r.source,
      source_ref: r.thread_ref ?? r.ref,
      url: r.url,
      key: null,
      requester_name: r.sender_name,
      requester_id: memberBy(ctx, 'slack_user_id', r.sender_id)?.id ?? null,
      col: r.manual ? 'todo' : 'inbox',
      confidence: r.manual ? 'confirmed' : 'candidate',
      due_date: v?.due_date ?? null,
      waiting_since: r.received_at,
      last_activity_at: r.received_at,
      excerpt: `${r.channel_label} · ${r.sender_name}`,
    });
    for (const url of urls) insert(ctx.db, 'task_links', { task_id: task.id, url, source: r.source, requester_name: r.sender_name, at: iso(ctx.now()) }, true);
    logEvent(ctx, member.id, task.id, r.manual ? 'manual_added' : 'detected', { source: r.source });
    created++;
    done(r);
  }
  return created;
}

/** 日中の定期実行: Gmail の新着を取り、たまった分を判定し、返信済みの依頼に完了を提案する。 */
export async function detectJob(ctx: Ctx, member: Member): Promise<number> {
  const now = ctx.now();
  if (ctx.mail && member.gmail_enabled) {
    try {
      const since = member.gmail_checked_at ? new Date(member.gmail_checked_at) : new Date(now.getTime() - 24 * 3600 * 1000);
      for (const input of await ctx.mail.fetchNew(member, since)) ingestRaw(ctx, member, input);
      update(ctx.db, 'members', { id: member.id }, { gmail_checked_at: iso(now) });
    } catch (e) {
      ctx.log(`Gmail の取得に失敗: ${member.name}`, e);
    }
  }
  const created = await processRaw(ctx, member);
  if (ctx.mail) {
    const open = activeTasks(ctx, member.id).filter((t) => t.source === 'gmail' && !t.suggest_done).slice(0, 20);
    for (const t of open) {
      try {
        if (await ctx.mail.hasReplied(member, t.source_ref, new Date(t.waiting_since ?? t.created_at))) patchTask(ctx, t.id, { suggest_done: 1 });
      } catch (e) {
        ctx.log('Gmail の返信確認に失敗', e);
      }
    }
  }
  return created;
}

/* ---------- Slack Events API ---------- */

export interface SlackEnvelope {
  event: {
    type: string;
    subtype?: string;
    bot_id?: string;
    user?: string;
    text?: string;
    ts?: string;
    thread_ts?: string;
    channel?: string;
    channel_type?: string;
    reaction?: string;
    item?: { type: string; channel: string; ts: string };
  };
  authorizations?: { user_id: string; is_bot: boolean }[];
}

export interface SlackHelpers {
  userName(id: string): Promise<string>;
  fetchMessage(userToken: string, channel: string, ts: string): Promise<{ user?: string; text?: string; thread_ts?: string } | null>;
}

function permalink(ctx: Ctx, channel: string, ts: string, threadTs?: string): string | null {
  if (!ctx.cfg.slackWorkspaceUrl) return null;
  const base = `${ctx.cfg.slackWorkspaceUrl.replace(/\/$/, '')}/archives/${channel}/p${ts.replace('.', '')}`;
  return threadTs && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channel}` : base;
}

/**
 * Slack のイベント1件を受ける。AI は呼ばず、ルールを通ったものを保存するだけ。
 * 読むのは、許可した本人宛のメンション・DM・本人が参加中のスレッドに限る。
 * ボットへの DM だった場合は、コマンドとして呼び出し元に返す。
 */
export async function ingestSlackEvent(ctx: Ctx, env: SlackEnvelope, h: SlackHelpers): Promise<{ command?: { member: Member; text: string } }> {
  const ev = env.event;
  const auth = env.authorizations?.[0];

  if (ev.type === 'reaction_added' && ev.reaction === ctx.cfg.slackAddEmoji && ev.item?.type === 'message' && ev.user) {
    const member = memberBy(ctx, 'slack_user_id', ev.user);
    if (!member?.slack_user_token) return {};
    const msg = await h.fetchMessage(decrypt(ctx.cfg.secret, member.slack_user_token), ev.item.channel, ev.item.ts);
    if (!msg?.text) return {};
    ingestRaw(ctx, member, {
      source: 'slack', ref: `${ev.item.channel}:${ev.item.ts}`, thread_ref: `${ev.item.channel}:${msg.thread_ts ?? ev.item.ts}`,
      channel_label: 'Slack', sender_name: msg.user ? await h.userName(msg.user) : 'Slack', sender_id: msg.user ?? null,
      text: msg.text, url: permalink(ctx, ev.item.channel, ev.item.ts, msg.thread_ts),
      received_at: new Date(Number(ev.item.ts) * 1000).toISOString(), manual: true,
    });
    await processRaw(ctx, member);
    return {};
  }

  if (ev.type !== 'message' || ev.bot_id || !ev.user || !ev.text || !ev.ts || !ev.channel) return {};
  if (ev.subtype && ev.subtype !== 'thread_broadcast') return {};

  const sender = memberBy(ctx, 'slack_user_id', ev.user);
  const isIm = ev.channel_type === 'im';
  if (isIm && auth?.is_bot) return sender ? { command: { member: sender, text: ev.text } } : {};

  const threadRef = `${ev.channel}:${ev.thread_ts ?? ev.ts}`;
  if (sender) {
    insert(ctx.db, 'thread_participation', { member_id: sender.id, thread_ref: threadRef }, true);
    // 完了の検知: 依頼のスレッドに本人が返信したら、完了を提案する
    const t = get<Task>(ctx.db, `SELECT * FROM tasks WHERE owner_id=? AND source='slack' AND source_ref=? AND col!='done' AND dismissed_at IS NULL`, sender.id, threadRef);
    if (t) patchTask(ctx, t.id, { suggest_done: 1, last_activity_at: iso(ctx.now()) });
  }

  const recipients = new Map<string, Member>();
  for (const m of ev.text.matchAll(/<@([A-Z0-9]+)>/g)) {
    const member = memberBy(ctx, 'slack_user_id', m[1]!);
    if (member) recipients.set(member.id, member);
  }
  if (isIm && auth && !auth.is_bot) {
    const member = memberBy(ctx, 'slack_user_id', auth.user_id);
    if (member) recipients.set(member.id, member);
  }
  for (const row of all<{ member_id: string }>(ctx.db, 'SELECT member_id FROM thread_participation WHERE thread_ref=?', threadRef)) {
    const member = get<Member>(ctx.db, 'SELECT * FROM members WHERE id=? AND active=1', row.member_id);
    if (member) recipients.set(member.id, member);
  }
  if (sender) recipients.delete(sender.id);

  const senderName = sender?.name ?? (await h.userName(ev.user));
  for (const member of recipients.values()) {
    if (!member.slack_user_token) continue; // 読み取りを許可していない人の分は保存しない
    ingestRaw(ctx, member, {
      source: 'slack', ref: `${ev.channel}:${ev.ts}`, thread_ref: threadRef,
      channel_label: isIm ? 'Slack · DM' : 'Slack', sender_name: senderName, sender_id: ev.user,
      text: ev.text, url: permalink(ctx, ev.channel, ev.ts, ev.thread_ts),
      received_at: new Date(Number(ev.ts) * 1000).toISOString(),
    });
  }
  return {};
}
