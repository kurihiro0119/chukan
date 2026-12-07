/**
 * Google: カレンダーの空き時間と Gmail の受信トレイ。
 * どちらも本人が許可したリフレッシュトークンで、本人の分だけを読む。
 */
import type { DatabaseSync } from 'node:sqlite';
import { all } from '../db.ts';
import { decrypt } from '../crypto.ts';
import type { CalendarPort, Interval, MailPort, Member, RawInput } from '../types.ts';

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/gmail.readonly',
].join(' ');

export function googleAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: GOOGLE_SCOPES,
    access_type: 'offline', prompt: 'consent', state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

async function tokenRequest(params: Record<string, string>): Promise<{ access_token: string; expires_in: number; refresh_token?: string; id_token?: string }> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const json = (await res.json()) as { access_token?: string; expires_in?: number; refresh_token?: string; id_token?: string; error?: string };
  if (!res.ok || !json.access_token) throw new Error(`Google の認可に失敗: ${json.error ?? res.status}`);
  return { access_token: json.access_token, expires_in: json.expires_in ?? 3600, refresh_token: json.refresh_token, id_token: json.id_token };
}

export async function googleExchangeCode(clientId: string, clientSecret: string, code: string, redirectUri: string): Promise<string> {
  const t = await tokenRequest({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, grant_type: 'authorization_code' });
  if (!t.refresh_token) throw new Error('Google からリフレッシュトークンが返りませんでした。もう一度許可し直してください。');
  return t.refresh_token;
}

/* ---------- ログイン(Google アカウント、組織のドメイン限定) ---------- */

export function googleLoginUrl(clientId: string, redirectUri: string, state: string, nonce: string, domain: string): string {
  // hd は Google の画面でアカウントを絞るための目印にすぎない。制限そのものは戻ってきた ID トークンで確かめる
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email', state, nonce, hd: domain, prompt: 'select_account' });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

export async function googleLoginExchange(clientId: string, clientSecret: string, code: string, redirectUri: string): Promise<string> {
  const t = await tokenRequest({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, grant_type: 'authorization_code' });
  if (!t.id_token) throw new Error('Google から ID トークンが返りませんでした');
  return t.id_token;
}

export interface IdClaims {
  iss?: string; aud?: string; exp?: number; email?: string; email_verified?: boolean; hd?: string; nonce?: string;
}

/**
 * ID トークンの中身を確かめて、メールアドレスを返す。だめなら理由を投げる。
 * トークンは Google のトークンエンドポイントから TLS で直接受け取ったものに限る(署名検証の代わり)。
 * ドメインはメールアドレスの文字列ではなく hd クレーム(Workspace の組織)で判定する。
 */
export function emailFromIdToken(idToken: string, opts: { clientId: string; domain: string; nonce: string; nowMs: number }): string {
  let c: IdClaims;
  try {
    c = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as IdClaims;
  } catch {
    throw new Error('ID トークンを読めません');
  }
  if (c.iss !== 'https://accounts.google.com' && c.iss !== 'accounts.google.com') throw new Error('発行元が Google ではありません');
  if (c.aud !== opts.clientId) throw new Error('このアプリ向けのトークンではありません');
  if (!c.exp || c.exp * 1000 <= opts.nowMs) throw new Error('トークンの期限が切れています');
  if (!c.nonce || c.nonce !== opts.nonce) throw new Error('ログインの手順をやり直してください');
  if (!c.email || c.email_verified !== true) throw new Error('メールアドレスを確認できません');
  if (c.hd?.toLowerCase() !== opts.domain || !c.email.toLowerCase().endsWith('@' + opts.domain)) {
    throw new Error(`${opts.domain} のアカウントでログインしてください`);
  }
  return c.email.toLowerCase();
}

interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate: string;
  snippet: string;
  payload: GmailPart;
}
interface GmailPart {
  mimeType: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string };
  parts?: GmailPart[];
}

const AUTOMATED = /no-?reply|notifications?@|mailer-daemon|donotreply|@linear\.app|@github\.com|@slack\.com/i;
/** 判定に渡す本文の上限。依頼の要点は冒頭にあるので、長いメールは先頭だけを見る。 */
const BODY_LIMIT = 2000;

function plainText(part: GmailPart): string {
  if (part.mimeType === 'text/plain' && part.body?.data) return Buffer.from(part.body.data, 'base64url').toString('utf8');
  for (const p of part.parts ?? []) {
    const t = plainText(p);
    if (t) return t;
  }
  return '';
}

export class GoogleClient implements CalendarPort, MailPort {
  private db: DatabaseSync;
  private clientId: string;
  private clientSecret: string;
  private secret: string;
  private gmailLabel: string;
  private tokens = new Map<string, { token: string; exp: number }>();

  constructor(db: DatabaseSync, opts: { clientId: string; clientSecret: string; secret: string; gmailLabel: string }) {
    this.db = db;
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.secret = opts.secret;
    this.gmailLabel = opts.gmailLabel;
  }

  private async accessToken(member: Member): Promise<string | null> {
    if (!member.google_refresh_token) return null;
    const hit = this.tokens.get(member.id);
    if (hit && hit.exp > Date.now() + 60_000) return hit.token;
    const t = await tokenRequest({
      client_id: this.clientId, client_secret: this.clientSecret,
      refresh_token: decrypt(this.secret, member.google_refresh_token), grant_type: 'refresh_token',
    });
    this.tokens.set(member.id, { token: t.access_token, exp: Date.now() + t.expires_in * 1000 });
    return t.access_token;
  }

  private async api<T>(token: string, url: string, init?: RequestInit): Promise<T> {
    const res = await fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    if (!res.ok) throw new Error(`Google API ${res.status}: ${new URL(url).pathname}`);
    return (await res.json()) as T;
  }

  /** 会議の入っている時間帯。予定の中身は読まない(freeBusy)。未連携なら DB の予定だけを見る。 */
  async busy(member: Member, from: Date, to: Date): Promise<Interval[]> {
    const local = localBusy(this.db, member, from, to);
    const token = await this.accessToken(member);
    if (!token) return local;
    const r = await this.api<{ calendars: Record<string, { busy: { start: string; end: string }[] }> }>(
      token, 'https://www.googleapis.com/calendar/v3/freeBusy',
      { method: 'POST', body: JSON.stringify({ timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: 'primary' }] }) },
    );
    return local.concat((r.calendars.primary?.busy ?? []).map((b) => ({ start: new Date(b.start), end: new Date(b.end) })));
  }

  /** 本人が To に入っている新着メール。メルマガ・自動通知・CC だけのものは除く。 */
  async fetchNew(member: Member, since: Date): Promise<RawInput[]> {
    if (!member.gmail_enabled) return [];
    const token = await this.accessToken(member);
    if (!token) return [];
    const after = Math.floor(since.getTime() / 1000);
    const base = 'https://gmail.googleapis.com/gmail/v1/users/me';
    const queries: { q: string; manual: boolean }[] = [
      { q: `in:inbox to:me after:${after} -category:promotions -category:social -category:updates -category:forums`, manual: false },
      { q: `label:${this.gmailLabel} after:${after}`, manual: true },
    ];
    const out = new Map<string, RawInput>();
    for (const { q, manual } of queries) {
      const list = await this.api<{ messages?: { id: string }[] }>(token, `${base}/messages?maxResults=30&q=${encodeURIComponent(q)}`);
      for (const { id } of list.messages ?? []) {
        const m = await this.api<GmailMessage>(token, `${base}/messages/${id}?format=full`);
        const h = (name: string): string => m.payload.headers?.find((x) => x.name.toLowerCase() === name)?.value ?? '';
        const from = h('from');
        if (!manual) {
          const toMe = h('to').toLowerCase().includes(member.email.toLowerCase());
          if (!toMe || h('list-unsubscribe') || /auto-/i.test(h('auto-submitted')) || AUTOMATED.test(from)) continue;
        }
        if (from.toLowerCase().includes(member.email.toLowerCase())) continue;
        const body = (plainText(m.payload) || m.snippet).slice(0, BODY_LIMIT);
        out.set(m.threadId, {
          source: 'gmail', ref: m.id, thread_ref: m.threadId, channel_label: 'Gmail',
          sender_name: from.replace(/\s*<.*>$/, '').replace(/^"|"$/g, '') || from, sender_id: null,
          text: `${h('subject')}\n${body}`,
          url: `https://mail.google.com/mail/u/0/#inbox/${m.threadId}`,
          received_at: new Date(Number(m.internalDate)).toISOString(),
          manual: manual || out.get(m.threadId)?.manual,
        });
      }
    }
    return [...out.values()];
  }

  async hasReplied(member: Member, threadRef: string, since: Date): Promise<boolean> {
    const token = await this.accessToken(member);
    if (!token) return false;
    const t = await this.api<{ messages: { labelIds?: string[]; internalDate: string }[] }>(
      token, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadRef}?format=minimal`,
    );
    return t.messages.some((m) => m.labelIds?.includes('SENT') && Number(m.internalDate) > since.getTime());
  }
}

function localBusy(db: DatabaseSync, member: Member, from: Date, to: Date): Interval[] {
  return all<{ start: string; end: string }>(
    db, 'SELECT start, end FROM busy_blocks WHERE member_id=? AND end>? AND start<?', member.id, from.toISOString(), to.toISOString(),
  ).map((b) => ({ start: new Date(b.start), end: new Date(b.end) }));
}

/** Google 未設定のときのカレンダー。DB の busy_blocks(デモ・手入力)だけを見る。 */
export class LocalCalendar implements CalendarPort {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  async busy(member: Member, from: Date, to: Date): Promise<Interval[]> {
    return localBusy(this.db, member, from, to);
  }
}
