/** Slack: DM の送信、署名検証、本人の許可(ユーザートークン)の取得。 */
import type { DatabaseSync } from 'node:sqlite';
import { get, run, update } from '../db.ts';
import { hmacHex, safeEqual } from '../crypto.ts';
import type { ChatPort, Dm, Member } from '../types.ts';

/** 本人宛の会話だけを読むためのユーザースコープ。 */
export const SLACK_USER_SCOPES = 'channels:history,groups:history,im:history,mpim:history,reactions:read';

export async function slackApi<T>(token: string, method: string, params: Record<string, unknown>, asJson = true): Promise<T> {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': asJson ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded',
    },
    body: asJson ? JSON.stringify(params) : new URLSearchParams(params as Record<string, string>).toString(),
  });
  const json = (await res.json()) as T & { ok: boolean; error?: string };
  if (!json.ok) throw new Error(`Slack API ${method}: ${json.error ?? res.status}`);
  return json;
}

type SlackBlock = Record<string, unknown>;

/** DM を Block Kit にする。Web の DM 欄と同じ内容になる。 */
export function toSlackBlocks(dm: Dm): { text: string; blocks: SlackBlock[] } {
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const blocks: SlackBlock[] = [];
  let fallback = '';
  dm.blocks.forEach((b, i) => {
    if (b.t === 'text') {
      const body = b.bold ? `*${esc(b.text)}*` : b.tone === 'warn' ? `:warning: ${esc(b.text)}` : esc(b.text);
      if (!fallback) fallback = b.text;
      blocks.push(b.tone === 'muted'
        ? { type: 'context', elements: [{ type: 'mrkdwn', text: body }] }
        : { type: 'section', text: { type: 'mrkdwn', text: body } });
    } else if (b.t === 'list') {
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: b.items.map((it, n) => `${n + 1}. ${esc(it)}`).join('\n') } });
    } else if (b.t === 'link') {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<${b.url}|${esc(b.label)}>` }] });
    } else {
      blocks.push({
        type: 'actions',
        block_id: `a${i}`,
        elements: b.actions.map((a) => ({
          type: 'button', action_id: a.id, value: a.id,
          text: { type: 'plain_text', text: a.label },
          ...(a.primary ? { style: 'primary' } : {}),
        })),
      });
    }
  });
  return { text: fallback || 'chukan', blocks };
}

export class SlackChat implements ChatPort {
  private db: DatabaseSync;
  private token: string;
  constructor(db: DatabaseSync, token: string) {
    this.db = db;
    this.token = token;
  }

  async send(member: Member, dm: Dm): Promise<void> {
    let userId = member.slack_user_id;
    if (!userId) {
      const r = await slackApi<{ user: { id: string } }>(this.token, 'users.lookupByEmail', { email: member.email }, false);
      userId = r.user.id;
      update(this.db, 'members', { id: member.id }, { slack_user_id: userId });
    }
    // 催促や指摘はチャンネルに出さない。送り先は常に本人との DM
    await slackApi(this.token, 'chat.postMessage', { channel: userId, ...toSlackBlocks(dm) });
  }

  async userName(userId: string): Promise<string> {
    const cached = get<{ v: string }>(this.db, 'SELECT v FROM kv WHERE k=?', `slack-user:${userId}`);
    if (cached) return cached.v;
    try {
      const r = await slackApi<{ user: { real_name?: string; name: string } }>(this.token, 'users.info', { user: userId }, false);
      const name = r.user.real_name || r.user.name;
      run(this.db, 'INSERT OR REPLACE INTO kv(k, v) VALUES(?, ?)', `slack-user:${userId}`, name);
      return name;
    } catch {
      return 'Slack ユーザー';
    }
  }
}

/** 何も送らない。Slack 未設定のとき(DM は Web の DM 欄で読む)。 */
export class NoChat implements ChatPort {
  async send(): Promise<void> {}
}

/** Slack からのリクエストの署名検証(v0)。5分より古いものは拒否する。 */
export function verifySlackSignature(secret: string, timestamp: string | undefined, rawBody: Buffer, signature: string | undefined, nowMs: number): boolean {
  if (!timestamp || !signature) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > 300) return false;
  return safeEqual(signature, 'v0=' + hmacHex(secret, `v0:${timestamp}:${rawBody.toString('utf8')}`));
}

export function slackAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ client_id: clientId, user_scope: SLACK_USER_SCOPES, redirect_uri: redirectUri, state });
  return `https://slack.com/oauth/v2/authorize?${q}`;
}

export async function slackExchangeCode(clientId: string, clientSecret: string, code: string, redirectUri: string): Promise<{ userId: string; token: string }> {
  const res = await fetch('https://slack.com/api/oauth.v2.access', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
  });
  const json = (await res.json()) as { ok: boolean; error?: string; authed_user?: { id: string; access_token?: string } };
  if (!json.ok || !json.authed_user?.access_token) throw new Error(`Slack の許可に失敗: ${json.error ?? '不明'}`);
  return { userId: json.authed_user.id, token: json.authed_user.access_token };
}

/** 絵文字で手動追加されたメッセージの本文を、本人のトークンで1件だけ読む。 */
export async function fetchSlackMessage(userToken: string, channel: string, ts: string): Promise<{ user?: string; text?: string; thread_ts?: string } | null> {
  const r = await slackApi<{ messages: { user?: string; text?: string; thread_ts?: string }[] }>(
    userToken, 'conversations.replies', { channel, ts, latest: ts, inclusive: 'true', limit: '1' }, false,
  );
  return r.messages[0] ?? null;
}
