/**
 * HTTP の入口。常に待ち受けるのは AI を使わない処理だけ:
 * Linear の Webhook、Slack のボタンとイベント、Web 画面の API。
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { dispatch, handleText } from './actions.ts';
import type { FakeLinear } from './adapters/linear-fake.ts';
import { emailFromIdToken, googleAuthorizeUrl, googleExchangeCode, googleLoginExchange, googleLoginUrl } from './adapters/google.ts';
import { verifyLinearSignature } from './adapters/linear.ts';
import { fetchSlackMessage, slackAuthorizeUrl, slackExchangeCode, verifySlackSignature, type SlackChat } from './adapters/slack.ts';
import { boardView } from './board.ts';
import { encrypt, signToken, verifyToken } from './crypto.ts';
import { teamView } from './dashboard.ts';
import { get, update } from './db.ts';
import { detectJob, ingestRaw, ingestSlackEvent, processRaw, type SlackEnvelope } from './detect.ts';
import { UserError, evening, morning, moveCard } from './flows.ts';
import { getMember, listMembers, memberBy, notify, resolveMessage } from './ledger.ts';
import { handleLinearWebhook, pullMember, type LinearWebhook } from './sync.ts';
import type { Column, Ctx, Member } from './types.ts';

const WEB_DIR = join(import.meta.dirname, '..', 'web');
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const COLUMNS: Column[] = ['inbox', 'todo', 'doing', 'waiting', 'done'];
const SESSION_DAYS = 30;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ServerDeps {
  slack?: SlackChat;
  fakeLinear?: FakeLinear;
}

async function rawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, '大きすぎます');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', ...headers });
  res.end(text);
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  return req.headers.cookie?.split(';').map((c) => c.trim().split('=')).find(([k]) => k === name)?.[1];
}

export function createApp(ctx: Ctx, deps: ServerDeps = {}): Server {
  const { cfg } = ctx;
  const nowMs = (): number => ctx.now().getTime();
  const secure = cfg.baseUrl.startsWith('https://') ? '; Secure' : '';
  const sessionCookie = (m: Member): string =>
    `chukan_s=${signToken(cfg.secret, { m: m.id }, SESSION_DAYS * 86400, nowMs())}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`;

  function currentMember(req: IncomingMessage): Member | null {
    const s = verifyToken<{ m: string }>(cfg.secret, cookie(req, 'chukan_s'), nowMs());
    const m = s ? getMember(ctx, s.m) : undefined;
    if (m?.active) return m;
    // デモではログインなしで最初のメンバーとして入る
    return cfg.demo ? (listMembers(ctx).find((x) => x.role === 'admin') ?? listMembers(ctx)[0] ?? null) : null;
  }
  function requireMember(req: IncomingMessage): Member {
    const m = currentMember(req);
    if (!m) throw new HttpError(401, cfg.allowedDomain ? 'ログインが必要です。' : 'ログインが必要です。Slack の DM にあるリンクから開いてください。');
    return m;
  }
  async function jsonBody<T>(req: IncomingMessage): Promise<T> {
    // フォーム送信によるなりすまし(CSRF)を避けるため、JSON 以外は受けない
    if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'application/json で送ってください');
    try {
      return JSON.parse((await rawBody(req)).toString('utf8')) as T;
    } catch {
      throw new HttpError(400, 'JSON を読めません');
    }
  }
  const background = (label: string, p: Promise<unknown>): void => {
    p.catch((e) => ctx.log(`${label} に失敗`, e));
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', cfg.baseUrl);
    const path = url.pathname;
    const method = req.method ?? 'GET';

    /* ----- 外部からの通知 ----- */

    if (method === 'POST' && path === '/webhooks/linear') {
      const body = await rawBody(req);
      if (!cfg.linearWebhookSecret || !verifyLinearSignature(cfg.linearWebhookSecret, body, req.headers['linear-signature'] as string | undefined)) {
        throw new HttpError(401, '署名が一致しません');
      }
      const payload = JSON.parse(body.toString('utf8')) as LinearWebhook & { webhookTimestamp?: number };
      if (payload.webhookTimestamp && Math.abs(nowMs() - payload.webhookTimestamp) > 60_000) throw new HttpError(401, '古い通知です');
      send(res, 200, { ok: true });
      background('Linear Webhook', handleLinearWebhook(ctx, payload));
      return;
    }

    if (method === 'POST' && (path === '/slack/events' || path === '/slack/interactions')) {
      const body = await rawBody(req);
      const ok = cfg.slackSigningSecret && verifySlackSignature(
        cfg.slackSigningSecret, req.headers['x-slack-request-timestamp'] as string | undefined, body,
        req.headers['x-slack-signature'] as string | undefined, nowMs(),
      );
      if (!ok) throw new HttpError(401, '署名が一致しません');

      if (path === '/slack/events') {
        const env = JSON.parse(body.toString('utf8')) as SlackEnvelope & { type: string; challenge?: string };
        if (env.type === 'url_verification') return send(res, 200, env.challenge ?? '');
        send(res, 200, '');
        if (env.type !== 'event_callback' || !deps.slack) return;
        const slack = deps.slack;
        background('Slack イベント', (async () => {
          const r = await ingestSlackEvent(ctx, env, { userName: (id) => slack.userName(id), fetchMessage: fetchSlackMessage });
          if (r.command) await handleText(ctx, r.command.member, r.command.text);
        })());
        return;
      }

      const payload = JSON.parse(new URLSearchParams(body.toString('utf8')).get('payload') ?? '{}') as {
        type?: string; user?: { id: string }; actions?: { action_id: string }[];
      };
      send(res, 200, '');
      const member = memberBy(ctx, 'slack_user_id', payload.user?.id ?? null);
      const actionId = payload.actions?.[0]?.action_id;
      if (payload.type !== 'block_actions' || !member || !actionId) return;
      background('Slack ボタン', (async () => {
        try {
          const r = await dispatch(ctx, member, actionId);
          if (r.warning) await notify(ctx, member, { kind: 'reply', blocks: [{ t: 'text', tone: 'warn', text: r.warning }] });
        } catch (e) {
          if (!(e instanceof UserError)) throw e;
          await notify(ctx, member, { kind: 'reply', blocks: [{ t: 'text', text: e.message }] });
        }
      })());
      return;
    }

    /* ----- ログイン ----- */

    if (cfg.allowedDomain && method === 'GET' && path === '/auth/login') {
      const nonce = randomBytes(16).toString('hex');
      const state = signToken(cfg.secret, { n: nonce }, 600, nowMs());
      res.writeHead(302, {
        location: googleLoginUrl(cfg.googleClientId!, `${cfg.baseUrl}/auth/login/callback`, state, nonce, cfg.allowedDomain),
        // このブラウザが始めたログインであることを戻りで確かめる
        'set-cookie': `chukan_o=${nonce}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=600${secure}`,
      });
      res.end();
      return;
    }
    if (cfg.allowedDomain && method === 'GET' && path === '/auth/login/callback') {
      const state = verifyToken<{ n: string }>(cfg.secret, url.searchParams.get('state') ?? undefined, nowMs());
      const code = url.searchParams.get('code');
      if (!state || !code || state.n !== cookie(req, 'chukan_o')) throw new HttpError(400, 'ログインを確認できませんでした。もう一度お試しください。');
      const idToken = await googleLoginExchange(cfg.googleClientId!, cfg.googleClientSecret!, code, `${cfg.baseUrl}/auth/login/callback`);
      let email: string;
      try {
        email = emailFromIdToken(idToken, { clientId: cfg.googleClientId!, domain: cfg.allowedDomain, nonce: state.n, nowMs: nowMs() });
      } catch (e) {
        throw new HttpError(403, (e as Error).message);
      }
      const m = get<Member>(ctx.db, 'SELECT * FROM members WHERE lower(email)=? AND active=1', email);
      if (!m) throw new HttpError(403, `${email} は chukan のメンバーに登録されていません。管理者に登録を依頼してください。`);
      res.writeHead(302, { location: '/', 'set-cookie': [sessionCookie(m), `chukan_o=; Path=/auth; Max-Age=0${secure}`] });
      res.end();
      return;
    }
    if (method === 'GET' && path === '/logout') {
      res.writeHead(302, { location: '/', 'set-cookie': `chukan_s=; Path=/; HttpOnly; Max-Age=0${secure}` });
      res.end();
      return;
    }
    if (method === 'GET' && path === '/login') {
      // ドメイン限定のログインを使うときは、DM のリンクでは入れない
      if (cfg.allowedDomain) {
        res.writeHead(302, { location: '/auth/login' });
        res.end();
        return;
      }
      const t = verifyToken<{ m: string }>(cfg.secret, url.searchParams.get('t') ?? undefined, nowMs());
      const m = t ? getMember(ctx, t.m) : undefined;
      if (!m?.active) throw new HttpError(401, 'リンクの期限が切れています。Slack で「ボード」と送ると新しいリンクが届きます。');
      res.writeHead(302, { location: '/', 'set-cookie': sessionCookie(m), 'referrer-policy': 'no-referrer' });
      res.end();
      return;
    }
    if (cfg.demo && method === 'GET' && path === '/dev/login') {
      const m = getMember(ctx, url.searchParams.get('m') ?? '');
      if (!m) throw new HttpError(404, 'メンバーが見つかりません');
      res.writeHead(302, { location: '/', 'set-cookie': sessionCookie(m) });
      res.end();
      return;
    }

    /* ----- 本人による連携の許可(Slack の読み取り、Gmail・カレンダー) ----- */

    if (method === 'GET' && (path === '/auth/slack' || path === '/auth/google')) {
      const me = requireMember(req);
      const provider = path.slice(6);
      const state = signToken(cfg.secret, { m: me.id, p: provider }, 600, nowMs());
      const redirect = `${cfg.baseUrl}${path}/callback`;
      const to = provider === 'slack'
        ? cfg.slackClientId && slackAuthorizeUrl(cfg.slackClientId, redirect, state)
        : cfg.googleClientId && googleAuthorizeUrl(cfg.googleClientId, redirect, state);
      if (!to) throw new HttpError(404, 'この連携はサーバー側で設定されていません');
      res.writeHead(302, { location: to });
      res.end();
      return;
    }
    if (method === 'GET' && (path === '/auth/slack/callback' || path === '/auth/google/callback')) {
      const me = requireMember(req);
      const provider = path.split('/')[2]!;
      const state = verifyToken<{ m: string; p: string }>(cfg.secret, url.searchParams.get('state') ?? undefined, nowMs());
      const code = url.searchParams.get('code');
      if (!state || state.m !== me.id || state.p !== provider || !code) throw new HttpError(400, '許可を確認できませんでした。もう一度お試しください。');
      const redirect = `${cfg.baseUrl}/auth/${provider}/callback`;
      if (provider === 'slack') {
        const r = await slackExchangeCode(cfg.slackClientId!, cfg.slackClientSecret!, code, redirect);
        update(ctx.db, 'members', { id: me.id }, { slack_user_id: r.userId, slack_user_token: encrypt(cfg.secret, r.token) });
      } else {
        const refresh = await googleExchangeCode(cfg.googleClientId!, cfg.googleClientSecret!, code, redirect);
        update(ctx.db, 'members', { id: me.id }, { google_refresh_token: encrypt(cfg.secret, refresh), gmail_enabled: 1 });
      }
      res.writeHead(302, { location: '/' });
      res.end();
      return;
    }

    /* ----- Web 画面の API(すべて本人の分だけを返す) ----- */

    if (path.startsWith('/api/')) {
      const me = requireMember(req);
      if (method === 'GET' && path === '/api/board') return send(res, 200, await boardView(ctx, me));
      if (method === 'GET' && path === '/api/team') {
        if (me.role !== 'admin') throw new HttpError(403, 'チームの状況は管理者だけが見られます');
        return send(res, 200, teamView(ctx));
      }
      if (method === 'GET' && path === '/api/members' && cfg.demo) {
        return send(res, 200, listMembers(ctx).map((m) => ({ id: m.id, name: m.name, role: m.role })));
      }
      if (method !== 'POST') throw new HttpError(404, 'not found');

      if (path === '/api/move') {
        const b = await jsonBody<{ taskId: string; col: Column }>(req);
        if (!COLUMNS.includes(b.col)) throw new HttpError(400, '列の指定が正しくありません');
        const r = await moveCard(ctx, me, String(b.taskId), b.col);
        return send(res, 200, { ok: true, warning: r.warning ?? null });
      }
      if (path === '/api/action') {
        const b = await jsonBody<{ id: string; messageId?: number }>(req);
        const r = await dispatch(ctx, me, String(b.id));
        if (b.messageId) resolveMessage(ctx, me.id, Number(b.messageId));
        return send(res, 200, { ok: true, warning: r.warning ?? null });
      }
      if (path === '/api/say') {
        const b = await jsonBody<{ text: string }>(req);
        const text = String(b.text ?? '').trim().slice(0, 500);
        if (!text) throw new HttpError(400, '本文が空です');
        await handleText(ctx, me, text);
        return send(res, 200, { ok: true });
      }
      if (path === '/api/sync') {
        await pullMember(ctx, me);
        return send(res, 200, { ok: true });
      }
      if (path === '/api/settings') {
        const b = await jsonBody<{ gmail?: boolean }>(req);
        // Gmail は任意参加。本人がいつでも止められる
        if (typeof b.gmail === 'boolean') update(ctx.db, 'members', { id: me.id }, { gmail_enabled: b.gmail ? 1 : 0 });
        return send(res, 200, { ok: true });
      }
      if (path === '/api/dev' && cfg.demo) {
        const b = await jsonBody<{ op: string; key?: string; state?: string; from?: string; text?: string; source?: 'slack' | 'gmail' }>(req);
        if (b.op === 'morning') await morning(ctx, me);
        else if (b.op === 'evening') await evening(ctx, me);
        else if (b.op === 'detect') await detectJob(ctx, me);
        else if (b.op === 'linear' && deps.fakeLinear) {
          const issue = deps.fakeLinear.moveByKey(String(b.key), String(b.state));
          if (!issue) throw new HttpError(400, 'チケットかステータスが見つかりません');
          await handleLinearWebhook(ctx, { action: 'update', type: 'Issue', data: { id: issue.id, stateId: issue.state.id } });
        } else if (b.op === 'incoming') {
          const ts = ctx.now().toISOString();
          ingestRaw(ctx, me, {
            source: b.source ?? 'slack', ref: `demo:${ts}`, thread_ref: `demo:${ts}`, channel_label: b.source === 'gmail' ? 'Gmail' : 'Slack · DM',
            sender_name: String(b.from ?? '誰か'), sender_id: null, text: String(b.text ?? ''), url: null, received_at: ts,
          });
          await processRaw(ctx, me);
        } else throw new HttpError(400, '不明な操作です');
        return send(res, 200, { ok: true });
      }
      throw new HttpError(404, 'not found');
    }

    /* ----- 画面 ----- */

    if (method === 'GET') {
      const rel = normalize(path === '/' ? '/index.html' : path);
      const file = join(WEB_DIR, rel);
      if (!file.startsWith(WEB_DIR) || !MIME[extname(file)]) throw new HttpError(404, 'not found');
      try {
        const data = await readFile(file);
        res.writeHead(200, { 'content-type': MIME[extname(file)]!, 'cache-control': 'no-cache' });
        res.end(data);
      } catch {
        throw new HttpError(404, 'not found');
      }
      return;
    }
    throw new HttpError(404, 'not found');
  }

  return createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) return ctx.log('応答後のエラー', e);
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, ...(e.status === 401 && cfg.allowedDomain ? { login: '/auth/login' } : {}) });
      if (e instanceof UserError) return send(res, 400, { error: e.message });
      ctx.log(`${req.method} ${req.url} でエラー`, e);
      send(res, 500, { error: 'サーバーでエラーが起きました' });
    });
  });
}
