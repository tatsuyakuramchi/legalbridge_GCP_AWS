# infra/aws

V3 と search-api を AWS で動かすためのインフラ定義の置き場。道具は **Terraform**（2026-12-13 決定）。
立て方と手でやることは `docs/aws/terraform.md`。

```
infra/aws/
  terraform/
    bootstrap/          state を置く S3（最初に 1 回）
    envs/prod/          本番。edge_mode = cognito（構成 B）か cloudflare（構成 A）。tests/ は mock の試験
    envs/google/        Google 側の Workload Identity（google プロバイダ）
    modules/            network・database・secrets・app・edge_cognito・edge_cloudflare・edge_targets・
                        cloudflared・jobs・monitoring・bastion・storage・github_oidc・google_wif
  images/Dockerfile.rds-ca  アプリのイメージに RDS の CA 束を足す 1 層
  migrate/Dockerfile        DB 移行の単発タスクのイメージ
  deploy-migrate-ecs.sh     タスクの中で infra/v3/deploy-migrate.sh を流す
  run-migrate-task.sh       GitHub Actions から移行タスクを起動して待つ
  render-task-def.sh        タスク定義の新しい版を登録（イメージと環境変数だけ差し替え）
  deploy-service.sh         ECS のサービスを切り替えて落ち着くまで待つ（戻されたら失敗）
  initial-load.sh           切替のとき 1 回だけ Cloud SQL → RDS
```

## どちらの構成でも守ること

- ECS と RDS は非公開サブネットに置く。ECS に届いてよいのは ALB だけ、RDS に届いてよいのは ECS と
  DB 移行の単発タスクと SSM の踏み台だけ（構成 A は ALB もインターネットに出さない）
- ログインなしで通すのは `/internal/*` と `/health` だけ。V3 本体が署名・共有シークレットで守る
- 秘密情報の値はコードに書かない。Secrets Manager の箱だけを作り、値は手で入れる
- GCP 版で決まっている定期実行の名前（`delivery-alert`・`daily`・`mail-intake`・`backlog-pull`・
  `flow-notice`・`order-alert`・`sale-ledger-sync`）とアラームの名前は変えない
