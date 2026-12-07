import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextBias, rank, select } from '../src/planner.ts';
import { freeMinutes, localDate, localHM, zonedToUtc } from '../src/time.ts';
import type { Task } from '../src/types.ts';

const NOW = new Date('2026-12-07T00:00:00Z');
const TODAY = '2026-12-07';

function t(id: string, over: Partial<Task> = {}): Task {
  return {
    id, owner_id: 'me', kind: 'impl', title: id, source: 'linear', source_ref: id, key: id, url: null,
    requester_name: null, requester_id: null, col: 'todo', confidence: 'confirmed', hold: null, due_date: null,
    priority: 3, estimate_min: 60, estimate_src: 'linear', linear_id: id, linear_team_id: 't', linear_state_id: 's',
    linear_state_name: 'Todo', waiting_since: null, last_activity_at: NOW.toISOString(), started_at: null, done_at: null,
    sum_what: null, sum_why: null, sum_done: null, suggest_done: 0, dismissed_at: null, archived_at: null, excerpt: null,
    created_at: '2026-12-01T00:00:00Z', updated_at: NOW.toISOString(), ...over,
  };
}
const ids = (rs: { task: Task }[]): string[] => rs.map((r) => r.task.id);
const ago = (h: number): string => new Date(NOW.getTime() - h * 3600_000).toISOString();

test('順序: 放置された依頼 → 待たせているもの → 着手済み → 期限が近いもの → 優先度', () => {
  const ranked = rank([
    t('low', { priority: 4 }),
    t('urgent', { priority: 1 }),
    t('due', { due_date: '2026-12-08', priority: 4 }),
    t('doing', { col: 'doing' }),
    t('review', { kind: 'review', requester_name: '山本', waiting_since: ago(3) }),
    t('stale', { kind: 'reply', requester_name: '田中', waiting_since: ago(26) }),
  ], NOW, TODAY, 1, 24);
  assert.deepEqual(ids(ranked), ['stale', 'review', 'doing', 'due', 'urgent', 'low']);
  assert.match(ranked[0]!.reasons.join(), /田中さんが26時間待っている/);
  assert.match(ranked[3]!.reasons.join(), /期限が明日/);
});

test('計画に入れないもの: 候補、待ち、ブロック中、完了', () => {
  const ranked = rank([
    t('cand', { confidence: 'candidate', col: 'inbox' }),
    t('waiting', { col: 'waiting' }),
    t('held', { hold: 'blocked' }),
    t('done', { col: 'done' }),
    t('ok'),
  ], NOW, TODAY, 1, 24);
  assert.deepEqual(ids(ranked), ['ok']);
});

test('キャパ: 収まる分だけを最大5件。収まらないものは飛ばして小さいものを入れる', () => {
  const ranked = rank([
    t('a', { priority: 1, estimate_min: 120 }),
    t('b', { priority: 2, estimate_min: 120 }),
    t('c', { priority: 3, estimate_min: 30 }),
  ], NOW, TODAY, 1, 24);
  assert.deepEqual(ids(select(ranked, 150, 5)), ['a', 'c']);
  // 1件目は収まらなくても入れる
  assert.deepEqual(ids(select(ranked, 10, 5)), ['a']);
  assert.equal(select(rank(Array.from({ length: 9 }, (_, i) => t(`x${i}`, { estimate_min: 5 })), NOW, TODAY, 1, 24), 600, 5).length, 5);
});

test('見積の補正: 個人のズレを掛け、実績から少しずつ寄せる', () => {
  assert.equal(rank([t('a', { estimate_min: 60 })], NOW, TODAY, 1.5, 24)[0]!.estMin, 90);
  assert.equal(nextBias(1, []), 1);
  assert.equal(nextBias(1, [2, 2, 2]), 1.2);
  assert.equal(nextBias(1, [100]), 1.4); // 外れ値は3倍で頭打ち
  assert.equal(nextBias(0.7, [0.1]), 0.7); // 下限
});

test('時刻: タイムゾーンをまたいでも日付と空き時間が合う', () => {
  assert.equal(localDate(new Date('2026-12-06T15:30:00Z'), 'Asia/Tokyo'), '2026-12-07');
  assert.equal(localHM(new Date('2026-12-06T15:30:00Z'), 'Asia/Tokyo'), '00:30');
  assert.equal(zonedToUtc('2026-12-07', '09:00', 'Asia/Tokyo').toISOString(), '2026-12-07T00:00:00.000Z');
  // 夏時間の切り替え日(ニューヨーク)
  assert.equal(zonedToUtc('2026-03-08', '09:00', 'America/New_York').toISOString(), '2026-03-08T13:00:00.000Z');
  const at = (hm: string): Date => zonedToUtc('2026-12-07', hm, 'Asia/Tokyo');
  const busy = [{ start: at('10:00'), end: at('11:00') }, { start: at('10:30'), end: at('11:30') }, { start: at('08:00'), end: at('09:30') }];
  assert.equal(freeMinutes(at('09:00'), at('18:00'), busy), 540 - 30 - 90);
});
