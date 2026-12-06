/** デモ用のデータ。メモリ上の Linear とメンバー、Slack・Gmail の依頼、会議を用意する。 */
import { insert } from './db.ts';
import type { FakeLinear } from './adapters/linear-fake.ts';
import { ingestRaw, processRaw } from './detect.ts';
import { morning } from './flows.ts';
import { getMember, listMembers } from './ledger.ts';
import { pullMember } from './sync.ts';
import { addDays, localDate, zonedToUtc } from './time.ts';
import type { Ctx } from './types.ts';

const TZ = 'Asia/Tokyo';
const PEOPLE = [
  ['ito', '伊藤', 'admin'], ['yamamoto', '山本', 'member'], ['tanaka', '田中', 'member'],
  ['sato', '佐藤', 'member'], ['suzuki', '鈴木', 'member'], ['takahashi', '高橋', 'member'],
] as const;

export async function seedDemo(ctx: Ctx, linear: FakeLinear): Promise<void> {
  const now = ctx.now();
  const today = localDate(now, TZ);
  const ago = (hours: number): string => new Date(now.getTime() - hours * 3600_000).toISOString();
  const at = (hm: string): string => zonedToUtc(today, hm, TZ).toISOString();

  for (const [id, name, role] of PEOPLE) {
    insert(ctx.db, 'members', { id, name, email: `${id}@example.com`, tz: TZ, role, linear_user_id: `u-${id}`, slack_user_id: `U${id.toUpperCase()}`, slack_user_token: 'demo' });
    linear.users.set(`${id}@example.com`, `u-${id}`);
  }
  const u = (id: string): { id: string; name: string } => ({ id: `u-${id}`, name: PEOPLE.find((p) => p[0] === id)![1] });

  // 伊藤(デモの本人)
  linear.add({ identifier: 'ENG-490', title: '通知設定APIのPRレビュー', assigneeId: 'u-ito', labels: ['review'], creator: u('yamamoto'), estimate: 0.5, updatedAt: ago(20), links: ['https://github.com/acme/app/pull/790'] });
  linear.add({ identifier: 'ENG-482', title: '決済リトライの上限処理', assigneeId: 'u-ito', priority: 2, estimate: 2, dueDate: addDays(today, 1), links: ['https://github.com/acme/app/pull/812'], description: 'リトライ回数に上限がなく、失敗が続くと無限に再試行する。上限と待ち時間を入れる。retry.ts が入口。' });
  linear.add({ identifier: 'ENG-455', title: '請求書PDFの文字化け修正', assigneeId: 'u-ito', priority: 2, estimate: 1 });
  linear.add({ identifier: 'ENG-495', title: '監査ログの検索条件を増やす', assigneeId: 'u-ito', priority: 4, estimate: 3 });
  linear.add({ identifier: 'ENG-498', title: '古い通知テンプレートの削除', assigneeId: 'u-ito', priority: 4 });
  linear.add({ identifier: 'ENG-471', title: 'Webhook再送キューの実装', assigneeId: 'u-ito', stateName: 'In Progress', startedAt: ago(50), updatedAt: ago(20), estimate: 3 });
  linear.add({ identifier: 'ENG-463', title: 'ログイン画面のエラー表示', assigneeId: 'u-ito', stateName: 'In Progress', startedAt: ago(1), estimate: 1 });
  linear.add({ identifier: 'ENG-440', title: '権限チェックのリファクタ', assigneeId: 'u-ito', stateName: 'In Review', startedAt: ago(90), updatedAt: ago(48) });
  linear.add({ identifier: 'ENG-458', title: '設定画面のレイアウト変更', assigneeId: 'u-ito', stateName: 'In Review', startedAt: ago(30), updatedAt: ago(4) });
  linear.add({ identifier: 'ENG-431', title: 'メール送信の再試行ログ追加', assigneeId: 'u-ito', stateName: 'Done', startedAt: ago(26), completedAt: ago(0.2) });

  // ほかのメンバー(ダッシュボード用)
  const review = (n: number, title: string, owner: string, from: string, hours: number): void => {
    linear.add({ identifier: `ENG-${n}`, title, assigneeId: `u-${owner}`, labels: ['review'], creator: u(from), updatedAt: ago(hours) });
  };
  const doing = (n: number, title: string, owner: string, hours: number): void => {
    linear.add({ identifier: `ENG-${n}`, title, assigneeId: `u-${owner}`, stateName: 'In Progress', startedAt: ago(hours + 5), updatedAt: ago(hours) });
  };
  doing(441, '権限モデルの移行', 'yamamoto', 6); doing(446, 'SSO設定画面', 'yamamoto', 20);
  review(467, '検索APIのPRレビュー', 'yamamoto', 'sato', 30); review(474, '通知バッチのPRレビュー', 'yamamoto', 'suzuki', 5);
  review(477, '請求CSV出力のPRレビュー', 'yamamoto', 'tanaka', 50); review(479, '監査ログ保存のPRレビュー', 'yamamoto', 'takahashi', 9);
  doing(451, '決済リトライの監視', 'tanaka', 3); doing(452, '返金フローの整理', 'tanaka', 28);
  review(480, 'ログ基盤のPRレビュー', 'tanaka', 'suzuki', 5);
  doing(412, '監査ログのエクスポート', 'sato', 125); doing(460, '料金ページの改修', 'sato', 2);
  review(481, 'SSOのPRレビュー', 'sato', 'yamamoto', 7);
  doing(428, '通知テンプレート整理', 'suzuki', 76); doing(462, 'バッチの再実行機能', 'suzuki', 4);
  doing(465, 'オンボーディング画面', 'takahashi', 3);

  for (const m of listMembers(ctx)) await pullMember(ctx, m);

  // 会議(空き時間の計算に使う)
  for (const [s, e] of [['10:00', '11:00'], ['14:00', '15:30'], ['16:00', '17:00']] as const) {
    insert(ctx.db, 'busy_blocks', { member_id: 'ito', start: at(s), end: at(e) });
  }

  // Slack・Gmail の依頼(受信箱の候補になる)
  const me = getMember(ctx, 'ito')!;
  const raw = (source: 'slack' | 'gmail', n: number, label: string, from: string, text: string, hours: number): void => {
    ingestRaw(ctx, me, { source, ref: `seed:${n}`, thread_ref: `seed:${n}`, channel_label: label, sender_name: from, sender_id: null, text, url: null, received_at: ago(hours) });
  };
  raw('slack', 1, 'Slack · #dev-billing', '田中', '請求CSVの出力仕様、この方針でいいか見てほしいです', 26);
  raw('slack', 2, 'Slack · DM', '佐藤', '料金ページの文言を確認してほしい', 3);
  raw('gmail', 3, 'Gmail · A社', '木村', '見積書の内容をご確認ください\nお世話になっております。添付の見積書について、金曜までにご確認をお願いできますか。', 5);
  // 既存チケットの PR を指す依頼。新しいカードは作られず ENG-482 に紐づく
  raw('slack', 4, 'Slack · #dev-payments', '田中', '決済リトライのPR、先に方針だけ見てもらえますか https://github.com/acme/app/pull/812', 2);
  await processRaw(ctx, me);

  await morning(ctx, me);
}
