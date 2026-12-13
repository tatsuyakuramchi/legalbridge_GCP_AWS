# AWS のインフラ（Terraform）の立て方

`infra/aws/terraform/` の使い方と、Terraform の外で手でやること。全体の方針は `docs/aws/README.md`。

## 1. 中身

| 置き場 | 中身 |
|---|---|
| `bootstrap/` | state を置く S3 のバケット（最初に 1 回だけ。state は手元） |
| `envs/prod/` | 本番。入口は `edge_mode` で選ぶ：`cognito`（構成 B）か `cloudflare`（構成 A） |
| `envs/google/` | Google 側の Workload Identity（GCP のプロジェクトに作る。`envs/prod` の後） |
| `modules/network` | VPC・公開／アプリ／DB のサブネット（2 AZ）・NAT（既定 1 つ）・S3 のエンドポイント |
| `modules/database` | RDS for PostgreSQL 17・SSL 必須・バックアップ 14 日（03:00 JST）・削除保護。マスターのパスワードは RDS が Secrets Manager で持つ |
| `modules/secrets` | Secrets Manager の箱だけ（値は手で入れる） |
| `modules/app` | ECR 3 つ・ECS クラスタ・V3／search-api のサービス・DB 移行のタスク定義・IAM・ログ。search-api → V3 は Service Connect |
| `modules/edge_cognito` | 構成 B：公開 ALB・ACM・Cognito（Google）・WAF・ルール（`/internal/*`・`/health` はログインなし） |
| `modules/edge_cloudflare`・`modules/cloudflared` | 構成 A：内部 ALB・cloudflared（ECS で 2 つ） |
| `modules/jobs` | 定期実行 7 本（EventBridge → `/internal/jobs/<名前>`、共有シークレット） |
| `modules/monitoring` | アラーム 5 本（GCP 版と同じ名前）・メール通知 |
| `modules/bastion` | SSM の中継（予備系の同期・初回の移し替え） |
| `modules/storage` | 保管用の S3（GCP の最終バックアップなど） |
| `modules/github_oidc` | GitHub Actions のデプロイ用ロール（main だけ。ECR・ECS・移行タスクだけ触れる） |

構成 A と B で違うのは入口だけ。DB・アプリ・定期実行・監視は同じものを作る。

## 2. 確かめたこと（2026-12-13）

- `terraform validate`（3 つのルートとも）・`terraform fmt`
- `terraform test`（`envs/prod/tests/edges.tftest.hcl`。AWS には触れない mock）：構成 A・B のどちらでも組み上がり、
  V3 に `AUTH_MODE`・`ALB_ARN`／`CF_ACCESS_*`・Workload Identity・業務の設定が渡ること、定期実行の本数、
  構成 A だけトンネルのトークンの箱と cloudflared ができること
- 本物の AWS への `plan`・`apply` はまだ（アカウントが無い）

## 3. 立てる順番

前提：AWS アカウント（IAM Identity Center で管理者を作り、ルートには MFA）、手元に Terraform 1.10 以上と AWS CLI。

1. **state のバケット**：`cd infra/aws/terraform/bootstrap && terraform init && terraform apply -var state_bucket=<一意の名前>`
2. **本番の設定**：`envs/prod` で `backend.hcl.example` → `backend.hcl`、`cognito.tfvars.example` か
   `cloudflare.tfvars.example` → `*.tfvars` に写して値を入れる（どちらも git に入らない）。
   `terraform init -backend-config=backend.hcl`。Mac・Windows でも使うなら
   `terraform providers lock -platform=linux_amd64 -platform=darwin_arm64 -platform=windows_amd64` でロックを作り、
   `.terraform.lock.hcl` はコミットする
3. **構成 B で DNS を Route 53 で持たないとき**：先に証明書だけ作る
   `terraform apply -var-file=cognito.tfvars -target=module.edge_cognito[0].aws_acm_certificate.this`
   → `terraform output certificate_validation_records` を DNS に入れる
4. **全体**：`terraform apply -var-file=<構成>.tfvars`（アプリのタスク数は 0 のまま）
5. **シークレットの値**：`terraform output secret_arns` の箱に入れる
   （`aws secretsmanager put-secret-value --secret-id <名前> --secret-string '<値>'`。GCP の Secret Manager と同じ値）
6. **DB**：`docs/aws/README.md` 4.5 章の `initial-load.sh`（ops-aws コンテナで。`.env` の `SSM_TARGET`・`RDS_HOST` は
   `terraform output ssm_target`・`rds_endpoint`、マスターのパスワードは `rds_master_user_secret_arn` から）。
   その後 RDS で、search-api の読み取りロールと同期用のロール（`infra/local/sql/backup_role.sql`）を作り、
   パスワードをシークレットに入れる
7. **イメージ**：ECR の 3 つ（`terraform output ecr_repository_urls`）に入れる（GitHub Actions のデプロイ。次の作業）。
   アプリのイメージには `infra/aws/images/Dockerfile.rds-ca` で RDS の CA 束を足す
8. **Google**：`envs/google` で `terraform apply -var-file=google.tfvars`（GCP の権限で）→ 出力を
   `google_wif_audience`・`google_wif_service_account` に入れる
9. **動かす**：`v3_desired_count = 1`・`search_api_desired_count = 1`、共有シークレットを入れたら `jobs_enabled = true` にして apply
10. **通知**：アラームのメールに購読の確認が届くので承認する

## 4. Terraform の外で手でやること

### 構成 B（Cognito）

- Google Cloud のコンソールで OAuth クライアント（ウェブアプリ）を作る。種類は**内部**（Workspace の外の人は
  ログインできない）。承認済みのリダイレクト URI は `https://<terraform output cognito_domain>/oauth2/idpresponse`
- DNS を Route 53 で持たないなら、2 つのホスト名を ALB（`terraform output alb_dns_name`）へ CNAME
- 社外の人（依頼者）は Google でログインできなくてよい：依頼者の資料提出は `/internal/*` の署名付きリンクで、ログインの外

### 構成 A（Cloudflare）

- Zero Trust › Networks › Tunnels でトンネルを作る（Cloudflare で管理する種類）。トークンを
  `legalbridge-cloudflared-tunnel-token` に入れる
- 公開ホスト名を 2 つ：`<app_hostname>` と `<search_hostname>` → `http://<terraform output alb_dns_name>`。
  どちらも「HTTP Host Header」にそのホスト名を入れる（内部 ALB はホスト名で振り分ける）
- Access › Applications：2 つのホスト名に Google Workspace でのログイン（会社のドメインだけ許す）。
  `<app_hostname>` の `/internal/*` と `/health` は **Bypass**（Slack・定期実行・依頼者の資料提出が使う）
- アプリの AUD タグとチームのドメインを `cf_access_aud`・`cf_access_team_domain` に入れて apply

## 5. 気をつけること

- **state に秘密が入る**：Google の OAuth クライアントのシークレット（構成 B）と、定期実行の共有シークレット（EventBridge の接続）。
  state のバケットは暗号化・非公開・版を残す（bootstrap がそう作る）。tfvars に秘密を書かず `TF_VAR_...` で渡す
- **タスク定義は GitHub Actions が更新する**：サービスはタスク定義の変化を無視する。環境変数を Terraform で変えたら、
  次のデプロイで反映される（デプロイの手順が Terraform の最新のタスク定義から作り直す）
- **RDS の削除保護**：`deletion_protection = true`、最後のスナップショットを残す。メジャーバージョンの更新は手で
- **NAT は 1 つ**（既定）：その AZ が落ちると外（Google・Slack・CloudSign）へ出られない。`single_nat_gateway = false` で 2 つ
- **外へ出る IP**：`terraform output nat_public_ips`。CloudSign・Backlog などで IP を許可しているなら足す
- **cloudflared の版**：既定は `latest`。動いた版に固定する（`cloudflared_image`）
- **費用の目安**（記憶ベース・東京・月）：NAT 約 45 ドル＋通信、ALB 約 20 ドル、RDS db.t4g.medium シングル AZ 約 60 ドル、
  Fargate（V3 2vCPU/4GB＋search-api 1vCPU/2GB を常時 1 つずつ）約 120 ドル、WAF 約 10 ドル。正しくは AWS の料金計算ツールで
