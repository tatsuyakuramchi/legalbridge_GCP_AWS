# legalbridge_GCP_AWS

LegalBridge V3（`apps/legalbridge-v3`）と search-api（`services/search-api`）を AWS へ移植するためのリポジトリ。
GCP 版（`tatsuyakuramchi/legalbridge_GCP_V2`）の履歴をそのまま引き継いでおり、
GCP 版の `main` を `upstream` として取り込み続ける。

計画と進み具合は `docs/aws/README.md`。インフラは `infra/aws/`（Terraform）。
search-api は V1 のリポジトリ（`LegalBridge_AI_GCP` の `release/api`）から写したもので、履歴は無い。

## 2 つの構成を両方作る

| 構成 | 入口とログイン | V3 の `AUTH_MODE` |
|---|---|---|
| A：Cloudflare あり | Cloudflare Access → ALB → ECS | `cloudflare`（実装済み・`cf-access.ts`） |
| B：Cloudflare なし | ALB + Amazon Cognito（Google 連携）→ ECS | `alb`（これから作る） |

DB（RDS for PostgreSQL）・ECS Fargate・Secrets Manager・EventBridge Scheduler・
CloudWatch・S3 は両方で共通。違うのは入口とログインの確かめ方だけにする。

Google（Drive・Gmail・Sheets）は、SA の鍵を発行できないので **Workload Identity 連携**で使う。
ECS のタスクロールを Google に渡して SA になりすます。鍵ファイルを前提にした作りを足さないこと。

## 守ること

- **業務ロジック・SQL・画面・帳票テンプレートは変えない。** 変えるのは GCP に依存した
  部分（認証、Google の資格情報の取り方、デプロイ、DB 移行の流し方）だけ。
- **GCP 版との差は小さく、足し算で作る。** 新しいファイル・新しい環境変数・新しい
  `AUTH_MODE` として足し、既存ファイルの書き換えは最小限にする。`upstream` の取り込みで
  衝突しないようにするため。GCP 用のファイル（`infra/gcp`・`infra/v3/cloudbuild.yaml`・
  `infra/v3/gateway` など）は消さずに残す。
- **V2（`apps/legalbridge`）は対象外。** GCP 版でも停止済み。触らない。
- 既存テーブル構造・`document_templates` の本文・`field_schema` を変えない（README の互換境界）。
- 秘密情報（鍵・パスワード・トークン）をリポジトリに入れない。このリポジトリは公開設定。

## 確認のしかた

```bash
npm ci
npm run typecheck:v3
npm run test:v3        # 2026-12-13 時点で 2889 件すべて合格
npm run build:v3

cd services/search-api && npm ci && npx tsc --noEmit   # search-api は別に入れる
```

## GCP 版の変更を取り込む

```bash
git remote add upstream https://github.com/tatsuyakuramchi/legalbridge_GCP_V2   # 初回だけ
git fetch upstream main
git merge upstream/main
```

詳しくは `docs/aws/README.md` の「GCP 版との同期」。
