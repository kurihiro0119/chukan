import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { emailFromIdToken, type IdClaims } from '../src/adapters/google.ts';
import { loadConfig } from '../src/config.ts';
import { signToken } from '../src/crypto.ts';
import { boardLink } from '../src/flows.ts';
import { createApp } from '../src/server.ts';
import { world } from './helpers.ts';

const NOW = Date.parse('2026-12-07T00:00:00Z');
const OPTS = { clientId: 'client-1', domain: 'example.com', nonce: 'n1', nowMs: NOW };
const GOOD: IdClaims = { iss: 'https://accounts.google.com', aud: 'client-1', exp: NOW / 1000 + 600, email: 'Ito@example.com', email_verified: true, hd: 'example.com', nonce: 'n1' };
const jwt = (c: IdClaims): string => `h.${Buffer.from(JSON.stringify(c)).toString('base64url')}.s`;

test('ログイン: 組織のドメインの、確認済みの Google アカウントだけを通す', () => {
  assert.equal(emailFromIdToken(jwt(GOOD), OPTS), 'ito@example.com');
  const bad: [string, IdClaims][] = [
    ['個人の Gmail(hd なし)', { ...GOOD, email: 'ito@gmail.com', hd: undefined }],
    ['別の組織', { ...GOOD, email: 'ito@other.com', hd: 'other.com' }],
    ['アドレスだけ似せたもの(hd が別)', { ...GOOD, hd: 'evil.com' }],
    ['ドメインを後ろに付けたもの', { ...GOOD, email: 'ito@example.com.evil.com' }],
    ['未確認のメール', { ...GOOD, email_verified: false }],
    ['別のアプリ向け', { ...GOOD, aud: 'client-2' }],
    ['発行元が違う', { ...GOOD, iss: 'https://evil.example' }],
    ['期限切れ', { ...GOOD, exp: NOW / 1000 - 1 }],
    ['別のログイン手順のもの', { ...GOOD, nonce: 'n2' }],
  ];
  for (const [name, claims] of bad) assert.throws(() => emailFromIdToken(jwt(claims), OPTS), Error, name);
  assert.throws(() => emailFromIdToken('not-a-token', OPTS));
});

test('設定: ALLOWED_DOMAIN には Google のクライアント設定が必要', () => {
  assert.throws(() => loadConfig({ CHUKAN_SECRET: 's', ALLOWED_DOMAIN: 'example.com' }), /GOOGLE_CLIENT_ID/);
  const cfg = loadConfig({ CHUKAN_SECRET: 's', ALLOWED_DOMAIN: '@Example.com', GOOGLE_CLIENT_ID: 'c', GOOGLE_CLIENT_SECRET: 'x' });
  assert.equal(cfg.allowedDomain, 'example.com');
});

test('入口: ドメイン限定のときは Google ログインだけが入口になり、Webhook は署名で守る', async () => {
  const w = world();
  Object.assign(w.ctx.cfg, { allowedDomain: 'example.com', googleClientId: 'client-1', googleClientSecret: 'x', linearWebhookSecret: 'wh' });
  w.ctx.now = () => new Date();
  const server = createApp(w.ctx).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const req = (path: string, init?: RequestInit): Promise<Response> => fetch(base + path, { redirect: 'manual', ...init });
  try {
    // 未ログインでは何も見えず、ログイン先を案内する
    const board = await req('/api/board');
    assert.equal(board.status, 401);
    assert.equal(((await board.json()) as { login: string }).login, '/auth/login');
    assert.equal((await req('/api/team')).status, 401);

    // DM のリンク(署名付き)では入れない
    const link = await req(`/login?t=${signToken(w.ctx.cfg.secret, { m: 'ito' }, 600, Date.now())}`);
    assert.equal(link.status, 302);
    assert.equal(link.headers.get('location'), '/auth/login');
    assert.equal(link.headers.get('set-cookie'), null);
    assert.equal(boardLink(w.ctx, w.me()), w.ctx.cfg.baseUrl);

    // ログインは Google に送る。ドメインの目印と、戻りを確かめるための nonce を付ける
    const login = await req('/auth/login');
    const to = new URL(login.headers.get('location')!);
    assert.equal(to.origin, 'https://accounts.google.com');
    assert.equal(to.searchParams.get('hd'), 'example.com');
    assert.equal(to.searchParams.get('scope'), 'openid email');
    assert.match(login.headers.get('set-cookie')!, new RegExp(`chukan_o=${to.searchParams.get('nonce')}; Path=/auth; HttpOnly`));

    // 始めたブラウザと違う(Cookie がない)戻りは拒否する
    const cb = await req(`/auth/login/callback?code=x&state=${to.searchParams.get('state')}`);
    assert.equal(cb.status, 400);

    // 正しいセッションなら入れる
    const session = `chukan_s=${signToken(w.ctx.cfg.secret, { m: 'ito' }, 600, Date.now())}`;
    assert.equal((await req('/api/board', { headers: { cookie: session } })).status, 200);

    // Webhook はログインではなく署名で守る(Google ログインの対象外)
    const hook = await req('/webhooks/linear', { method: 'POST', body: '{}', headers: { 'linear-signature': 'bad' } });
    assert.equal(hook.status, 401);
    assert.equal(((await hook.json()) as { login?: string }).login, '/auth/login');
  } finally {
    server.close();
  }
});
