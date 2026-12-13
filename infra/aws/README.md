# infra/aws

V3 と search-api を AWS で動かすためのインフラ定義の置き場。道具は **Terraform**（2026-12-13 決定）。
Terraform はまだ無く、置く予定の形だけを書いておく。DB の移行の道具は先にある（`docs/aws/README.md` 4.5 章）。

```
infra/aws/
  migrate/Dockerfile      DB 移行の単発タスクのイメージ（済み）
  deploy-migrate-ecs.sh   タスクの中で infra/v3/deploy-migrate.sh を流す（済み）
  run-migrate-task.sh     GitHub Actions から移行タスクを起動して待つ（済み）
  initial-load.sh         切替のとき 1 回だけ Cloud SQL → RDS（済み）
  modules/
    network/      VPC・サブネット（公開・非公開）・NAT・VPC エンドポイント
    database/     RDS for PostgreSQL・パラメータグループ・バックアップ・PITR
    app/          ECR・ECS クラスタ・タスク定義・サービス（V3・search-api）・タスクロール・ロググループ
    secrets/      Secrets Manager（DB パスワード・Webhook の共有シークレット・連携の資格情報。Google の SA 鍵は発行しない＝Workload Identity）
    jobs/         EventBridge Scheduler（定期実行 7 本）・API 送信先・接続
    storage/      S3（予備系の写し・DB の書き出し・最終バックアップ）
    monitoring/   CloudWatch のアラーム 5 本・合成監視（/health）
    google-wif/   Google 側：Workload Identity プール・AWS プロバイダ・SA へのなりすまし権限（google プロバイダ）
    edge-cloudflare/  構成 A：ALB（Cloudflare の IP だけ許可）・Cloudflare Access のアプリと方針
    edge-cognito/     構成 B：ALB（WAF）・Cognito のユーザープールと Google の IdP・リスナールール
  envs/
    cloudflare/   構成 A：共通モジュール + edge-cloudflare
    cognito/      構成 B：共通モジュール + edge-cognito
```

## どちらの構成でも守ること

- ECS と RDS は非公開サブネットに置く。ECS に届いてよいのは ALB だけ、RDS に届いてよいのは ECS と
  DB 移行の単発タスクと SSM の踏み台だけ
- ログインなしで通すのは `/internal/*` と `/health` だけ。V3 本体が署名・共有シークレットで守る
- 秘密情報の値はコードに書かない。Secrets Manager の箱だけを作り、値は手で入れる
- GCP 版で決まっている定期実行の名前（`delivery-alert`・`daily`・`mail-intake`・`backlog-pull`・
  `flow-notice`・`order-alert`・`sale-ledger-sync`）とアラームの名前は変えない
