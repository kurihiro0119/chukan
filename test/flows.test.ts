import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatch, handleText } from '../src/actions.ts';
import { boardView } from '../src/board.ts';
import { teamView } from '../src/dashboard.ts';
import { all, get, insert } from '../src/db.ts';
import { UserError, evening, morning, moveCard, planView } from '../src/flows.ts';
import { getMember } from '../src/ledger.ts';
import { tick } from '../src/scheduler.ts';
import { handleLinearWebhook, pullMember } from '../src/sync.ts';
import type { LlmPort, Task } from '../src/types.ts';
import { hoursAgo, world, type World } from './helpers.ts';

function seed(w: World): void {
  w.linear.add({ identifier: 'ENG-490', title: '通知設定APIのPRレビュー', assigneeId: 'u-ito', labels: ['review'], creator: { id: 'u-yamamoto', name: '山本' }, estimate: 0.5, updatedAt: hoursAgo(w, 20) });
  w.linear.add({ identifier: 'ENG-482', title: '決済リトライの上限処理', assigneeId: 'u-ito', priority: 2, estimate: 2, dueDate: '2026-12-08' });
  w.linear.add({ identifier: 'ENG-455', title: '請求書PDFの文字化け修正', assigneeId: 'u-ito', priority: 2, estimate: 1 });
  w.linear.add({ identifier: 'ENG-495', title: '監査ログの検索', assigneeId: 'u-ito', priority: 4, estimate: 5 });
  w.linear.add({ identifier: 'ENG-441', title: '権限モデルの移行', assigneeId: 'u-yamamoto', stateName: 'In Progress' });
}

test('朝: 空き時間の7割に収まる計画を DM し、Linear の内容を台帳に写す', async () => {
  const w = world();
  seed(w);
  await morning(w.ctx, w.me());
  // 9:00〜18:30 から昼休み1時間を引いて 510分。その7割 = 357分
  const view = planView(w.ctx, w.me())!;
  assert.equal(view.plan.free_min, 510);
  assert.equal(view.plan.capacity_min, 357);
  assert.deepEqual(view.items.map((x) => x.task.key), ['ENG-490', 'ENG-482', 'ENG-455']); // ENG-495(300分)は入らない
  assert.match(w.lastText(), /おはようございます。今日は3件です\(空き 8\.5時間のうち 3\.5時間\)/);
  assert.match(w.lastText(), /plan\.ok plan\.swap/);
  assert.equal(w.task('ENG-490').kind, 'review');
  assert.equal(w.task('ENG-490').requester_name, '山本');
  assert.match(w.task('ENG-490').sum_why!, /山本さんが20時間待っている/);
  // 他人のタスクは本人の計画に入らない
  assert.equal(all<Task>(w.ctx.db, `SELECT * FROM tasks WHERE owner_id='ito'`).length, 4);
});

test('完了報告: Linear を更新し、保存済みの次の1件を3行で返す(AI は呼ばない)', async () => {
  let calls = 0;
  const llm: LlmPort = {
    summarize: async (items) => { calls++; return new Map(items.map((i) => [i.id, { what: `${i.title}をやる`, why: i.reasons.join('、') || '順番', done: '終わらせる。まず開く', estimate_min: null }])); },
    classify: async () => new Map(),
  };
  const w = world({ llm });
  seed(w);
  await morning(w.ctx, w.me());
  assert.equal(calls, 1);
  await handleText(w.ctx, w.me(), 'ENG-490 終わった');
  assert.equal(calls, 1);
  assert.equal(w.linear.issues.get('lin-ENG-490')!.state.name, 'Done');
  assert.equal(w.task('ENG-490').col, 'done');
  const text = w.lastText();
  assert.match(text, /ENG-490 通知設定APIのPRレビュー を完了にしました。Linear も更新済みです。/);
  assert.match(text, /次: ENG-482 決済リトライの上限処理/);
  assert.match(text, /何を: 決済リトライの上限処理をやる\nなぜ今: 期限が明日、優先度が高\n完了条件: 終わらせる。まず開く/);
  assert.match(text, new RegExp(`start:${w.task('ENG-482').id}`));
});

test('完了報告: 他人のタスクや存在しないキーでは何も変えない', async () => {
  const w = world();
  seed(w);
  await morning(w.ctx, w.me());
  await pullMember(w.ctx, getMember(w.ctx, 'yamamoto')!);
  await handleText(w.ctx, w.me(), 'ENG-441 終わった');
  assert.match(w.lastText(), /ENG-441 はあなたのタスクに見つかりませんでした/);
  assert.equal(w.linear.issues.get('lin-ENG-441')!.state.name, 'In Progress');
  await assert.rejects(moveCard(w.ctx, w.me(), w.task('ENG-441').id, 'done'), UserError);
});

test('カンバン → Linear: 動かすとステータスが変わり、戻ってきた Webhook は無視する', async () => {
  const w = world();
  seed(w);
  await pullMember(w.ctx, w.me());
  const id = w.task('ENG-482').id;

  await moveCard(w.ctx, w.me(), id, 'doing');
  assert.equal(w.linear.issues.get('lin-ENG-482')!.state.name, 'In Progress');
  assert.equal(await handleLinearWebhook(w.ctx, { action: 'update', type: 'Issue', data: { id: 'lin-ENG-482', stateId: 'st-progress' } }), 'echo');

  await moveCard(w.ctx, w.me(), id, 'waiting');
  assert.equal(w.linear.issues.get('lin-ENG-482')!.state.name, 'In Review');
  assert.equal(w.task('ENG-482').col, 'waiting');

  // 「完了」に動かすのは完了報告と同じ扱い: 次の指示が届く
  const before = w.sent.length;
  await moveCard(w.ctx, w.me(), id, 'done');
  assert.equal(w.linear.issues.get('lin-ENG-482')!.state.name, 'Done');
  assert.equal(w.sent.length, before + 1);
  assert.match(w.lastText(), /次: ENG-490/);
});

test('Linear → カンバン: Linear 側の変更でカードが動く。食い違いは Linear が正', async () => {
  const w = world();
  seed(w);
  await pullMember(w.ctx, w.me());
  w.linear.moveByKey('ENG-455', 'In Progress');
  assert.equal(await handleLinearWebhook(w.ctx, { action: 'update', type: 'Issue', data: { id: 'lin-ENG-455', stateId: 'st-progress' } }), 'applied');
  assert.equal(w.task('ENG-455').col, 'doing');
  assert.ok(w.task('ENG-455').started_at);

  // 担当が外れたらボードから消える
  w.linear.issues.get('lin-ENG-455')!.assigneeId = 'u-nobody';
  await handleLinearWebhook(w.ctx, { action: 'update', type: 'Issue', data: { id: 'lin-ENG-455' } });
  assert.ok(w.task('ENG-455').archived_at);

  // Linear への書き込みが失敗したら、台帳は変えない
  w.linear.failWrites = true;
  await assert.rejects(moveCard(w.ctx, w.me(), w.task('ENG-482').id, 'doing'));
  assert.equal(w.task('ENG-482').col, 'todo');
  assert.equal(get<{ c: number }>(w.ctx.db, 'SELECT count(*) c FROM sync_echo')!.c, 0);
});

test('WIP 制限: 上限を超えて着手すると警告する(止めはしない)', async () => {
  const w = world();
  seed(w);
  await pullMember(w.ctx, w.me());
  assert.equal((await dispatch(w.ctx, w.me(), `start:${w.task('ENG-482').id}`)).warning, undefined);
  assert.equal((await dispatch(w.ctx, w.me(), `start:${w.task('ENG-455').id}`)).warning, undefined);
  assert.match((await dispatch(w.ctx, w.me(), `start:${w.task('ENG-495').id}`)).warning!, /進行中が3件になりました\(上限2件\)/);
});

test('入れ替え・見送り: 外した分は次の候補で埋め、見送ったものは今日は戻さない', async () => {
  const w = world();
  seed(w);
  w.linear.add({ identifier: 'ENG-499', title: '小さな修正', assigneeId: 'u-ito', priority: 4, estimate: 1 });
  await morning(w.ctx, w.me());
  await dispatch(w.ctx, w.me(), `swapout:${w.task('ENG-482').id}`);
  const open = (): (string | null)[] => planView(w.ctx, w.me())!.items.filter((x) => x.item.outcome === null).map((x) => x.task.key);
  assert.deepEqual(open(), ['ENG-490', 'ENG-455', 'ENG-499']);

  await dispatch(w.ctx, w.me(), `skip:${w.task('ENG-490').id}`);
  assert.match(w.lastText(), /今日は見送ります。\n次: ENG-455/);
  await dispatch(w.ctx, w.me(), 'replan');
  assert.ok(!open().includes('ENG-490') && !open().includes('ENG-482'));
});

test('夕方: Linear で完了を判定し、残りだけ理由を聞く。ブロックは待ちに回し、見積のズレを学習する', async () => {
  const w = world();
  seed(w);
  await morning(w.ctx, w.me());
  await dispatch(w.ctx, w.me(), `start:${w.task('ENG-490').id}`);
  w.clock.now = new Date('2026-12-07T01:00:00Z'); // 30分の見積に1時間かかった
  w.linear.moveByKey('ENG-490', 'Done'); // Linear 側で完了にした
  w.clock.now = new Date('2026-12-07T08:30:00Z');
  await evening(w.ctx, w.me());

  const text = w.lastText();
  assert.match(text, /今日の振り返りです。1件完了、2件が残っています/);
  assert.doesNotMatch(text, /ENG-490/);
  assert.match(text, /ENG-482 決済リトライの上限処理 はどうなりましたか?/);
  assert.equal(w.me().estimate_bias, 1.2);

  await dispatch(w.ctx, w.me(), `ev:${w.task('ENG-482').id}:blocked`);
  assert.equal(w.task('ENG-482').hold, 'blocked');
  await dispatch(w.ctx, w.me(), `ev:${w.task('ENG-455').id}:interrupted`);

  // 翌朝: ブロック中のものは計画に入らず、残りは引き継がれる
  w.clock.now = new Date('2026-12-08T00:00:00Z');
  await morning(w.ctx, w.me());
  assert.deepEqual(planView(w.ctx, w.me())!.items.map((x) => x.task.key), ['ENG-455']);
});

test('定期実行: 朝・夕は1日1回ずつ、週末は動かない', async () => {
  const w = world();
  seed(w);
  await tick(w.ctx);
  await tick(w.ctx);
  assert.equal(w.sent.filter((s) => s.dm.kind === 'morning').length, 2); // 2人に1回ずつ
  w.clock.now = new Date('2026-12-07T08:30:00Z');
  await tick(w.ctx);
  await tick(w.ctx);
  assert.equal(w.sent.filter((s) => s.dm.kind === 'evening').length, 2);
  w.clock.now = new Date('2026-12-12T00:00:00Z'); // 土曜
  const n = w.sent.length;
  await tick(w.ctx);
  assert.equal(w.sent.length, n);
});

test('定期実行: 昼過ぎまで止まっていても、起きた時点で朝の計画を1回出す', async () => {
  const w = world();
  seed(w);
  w.clock.now = new Date('2026-12-07T05:00:00Z'); // 14:00。朝は動いていなかった
  await tick(w.ctx);
  await tick(w.ctx);
  assert.equal(w.sent.filter((s) => s.dm.kind === 'morning').length, 2);
  assert.equal(w.sent.filter((s) => s.dm.kind === 'evening').length, 0);

  const late = world();
  seed(late);
  late.clock.now = new Date('2026-12-07T08:00:00Z'); // 17:00。夕方の確認の直前には出さない
  await tick(late.ctx);
  assert.equal(late.sent.filter((s) => s.dm.kind === 'morning').length, 0);
  late.clock.now = new Date('2026-12-07T13:00:00Z'); // 22:00。夕方の確認は遅れても出す
  await tick(late.ctx);
  assert.equal(late.sent.filter((s) => s.dm.kind === 'evening').length, 2);
});

test('プライバシー: ダッシュボードは件数と Linear のチケットだけ。Slack 由来の題名は出さない', async () => {
  const w = world();
  seed(w);
  await pullMember(w.ctx, w.me());
  insert(w.ctx.db, 'tasks', {
    id: 'secret', owner_id: 'ito', kind: 'review', title: '給与テーブルの確認', source: 'slack', source_ref: 'C1:1', col: 'todo',
    requester_name: '田中', waiting_since: hoursAgo(w, 30), last_activity_at: hoursAgo(w, 100), created_at: hoursAgo(w, 100), updated_at: hoursAgo(w, 100),
  });
  const json = JSON.stringify(teamView(w.ctx));
  assert.doesNotMatch(json, /給与テーブル/);
  assert.match(json, /Slack の依頼/);
  const view = teamView(w.ctx);
  assert.deepEqual(view.members.find((m) => m.name === '伊藤'), { name: '伊藤', doing: 0, reviews: 2, over: false });
  assert.equal(view.totals.reviewsOver24h, 1);

  // 本人のボードには本人の分だけが出る
  const board = JSON.stringify(await boardView(w.ctx, w.me()));
  assert.match(board, /給与テーブルの確認/);
  assert.doesNotMatch(board, /権限モデルの移行/);
});
