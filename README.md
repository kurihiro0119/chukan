# chukan

AI が中間管理職として、メンバーのタスク状況を可視化し、毎日の計画と次の指示を出すサービス。

## 何を解決するか

AI によって作業の消化が速くなった結果、人間の判断とレビューがボトルネックになっている。
chukan の役割はタスクを増やすことではなく、**同時に抱える量を絞り、次の1件だけを渡す**こと。

## できること

- Linear・Slack・Gmail のタスクと依頼を1つの台帳に集約する
- 毎朝、その日の空き時間に収まる計画を作って Slack DM で通知する
- 完了報告を受けたら、次の1件を3行で渡す
- 夕方に消化状況を確認し、残りを翌朝の計画に回す
- 個人カンバンで自分のタスクを管理する(Linear と双方向同期)
- Linear にない依頼(Slack・Gmail のレビュー依頼など)を受信箱で拾う
- チームの負荷と詰まりをダッシュボードで見せる

## ドキュメント

- [要件](docs/requirements.md)
- [設計](docs/design.md)

## 関連資料

- 設計の全体図(Whiteboard): https://claude.ai/artifact/XmHPbgV5sikXKWW9fRZreS
- 画面デザイン: https://claude.ai/artifact/VyULTotoh9duQLS69Rk9eG

## 状態

フェーズ1〜3の機能を実装済み。ただし本物の Linear・Slack・Google・Claude にはまだつないでいない。
確認できているのは、テスト(`npm test`)とデモ(メモリ上の作り物のデータ)での動作まで。

## 試す

Node.js 24 以上が必要。

```bash
npm install
```

```bash
npm run demo
```

http://localhost:8787 を開くと、作り物のデータでカンバン・DM・チームダッシュボードを触れる。
画面上部の「デモ」のボタンで、朝の計画、夕方の確認、Slack の依頼、Linear 側の変更を起こせる。

```bash
npm test
```

## 本物につなぐ

1. `.env.example` を `.env` にコピーして値を入れる(まず `CHUKAN_SECRET` と Linear・Slack の4つ)
2. メンバーを登録する: `node src/main.ts member add 山田 yamada@example.com admin`(メールは Linear・Slack と同じもの)
3. `npm start`
4. 外部サービス側の設定
   - **Linear**: API キーを作る。Webhook を `<BASE_URL>/webhooks/linear` に向け、Issue の変更を送る
   - **Slack アプリ**: ボットに `chat:write` `users:read` `users:read.email` `im:history`。
     Interactivity を `<BASE_URL>/slack/interactions`、Events を `<BASE_URL>/slack/events` に向ける(`message.im`、依頼検出を使うなら `message.channels` `message.groups` `message.mpim` `reaction_added` をユーザー側で購読)。
     依頼検出を使う場合は OAuth の戻り先に `<BASE_URL>/auth/slack/callback` を登録する
   - **Google**(任意): OAuth クライアントの戻り先に `<BASE_URL>/auth/google/callback` を登録する
   - **Claude**: `ant auth login` か `ANTHROPIC_API_KEY`。なくても定型文とルールで動く

Slack・Gmail の読み取りは、各メンバーがマイタスク画面の下部から自分で許可する。

技術構成と実装上の判断は [設計](docs/design.md) の 9章を参照。
