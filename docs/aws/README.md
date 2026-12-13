# LegalBridge V3 の AWS 移植

GCP（Cloud Run・Cloud SQL）で動いている V3 を、AWS（ECS Fargate・RDS for PostgreSQL）へ移す。
入口の違う 2 つの構成を両方作り、どちらでも同じイメージ・同じ DB で動くようにする。

- 起点：GCP 版 `main` の `f39f9d84`（2026-12-12）。履歴ごと引き継いだ
- 起点の確認：`typecheck:v3` 通過、`test:v3` 2889 件すべて合格、`build:v3` 成功（2026-12-13）
- 移植計画の全体（費用・リスク・切替手順）は claude.ai の計画書にある。ここには作業に要ることだけを書く

## 1. 2 つの構成

```
A：Cloudflare あり
  ブラウザ・Slack・searchAPI ─▶ Cloudflare Access ─▶ ALB ─▶ ECS（V3）─▶ RDS
                               （/internal/* と /health はログインなしで通す）

B：Cloudflare なし
  ブラウザ・Slack・searchAPI ─▶ ALB（WAF）─┬─ 画面・API：Cognito でログイン（Google 連携）─▶ ECS（V3）─▶ RDS
                                          └─ /internal/* と /health：ログインなしで ECS へ
```

| | A：Cloudflare あり | B：Cloudflare なし |
|---|---|---|
| ログイン | Cloudflare Access（Google かメールの確認コード） | Cognito のホストされた画面（Google Workspace を IdP にする） |
| V3 の `AUTH_MODE` | `cloudflare`（実装済み） | `alb`（新しく作る） |
| V3 が確かめるもの | `Cf-Access-Jwt-Assertion`（RS256、チームの公開鍵） | `x-amzn-oidc-data`（ES256、リージョンの公開鍵。署名した ALB の ARN も照合） |
| ALB に届いてよい通信 | Cloudflare の IP だけ（セキュリティグループ）。または Cloudflare Tunnel で ALB を公開しない | どこからでも（WAF を付ける） |
| DNS | Cloudflare | Route 53 か今の管理先 |
| 費用の目安（記憶ベース） | Access は 50 人まで無料 | Cognito は月 1 万人程度まで無料 |

どちらも、Slack・定期実行・依頼者の資料提出・searchAPI が使う `/internal/*` はログインの外に置き、
V3 本体が Slack の署名・共有シークレット（`x-lb-webhook-token`）・署名付きリンクで守る（今と同じ）。
GCP 版の公開口 `legalbridge-v3-gateway` はどちらの構成でも使わない。

### 共通部分

| GCP | AWS |
|---|---|
| Cloud Run（V3） | ECS Fargate（2 vCPU・4 GB から。Chromium で PDF を作るため） |
| Cloud SQL | RDS for PostgreSQL（同じメジャーバージョン・PITR 7 日・バックアップ 14 世代） |
| Secret Manager | Secrets Manager（タスク定義の `secrets` で環境変数として渡す） |
| Cloud Scheduler | EventBridge Scheduler + API 送信先（`x-lb-webhook-token` を付ける） |
| Cloud Build・Artifact Registry | GitHub Actions（OIDC）・ECR。DB 移行は ECS の単発タスク |
| Cloud Monitoring | CloudWatch（アラーム 5 本を同じ名前で） |
| Cloud SQL Auth Proxy | SSM のポートフォワーディング（443 番だけで通る） |
| （バケットを作れなかった） | S3（予備系の写し・DB の書き出し・GCP の最終バックアップ） |
| 実行 SA（ADC） | Google のサービスアカウント鍵（Secrets Manager → コンテナ内のファイル） |

## 2. 環境変数

GCP 版の `infra/v3/cloudbuild.yaml` が渡しているものは、そのまま同じ名前で渡す。違うのは次だけ。

| 変数 | A | B | 中身 |
|---|---|---|---|
| `AUTH_MODE` | `cloudflare` | `alb` | |
| `CF_ACCESS_TEAM_DOMAIN`・`CF_ACCESS_AUD` | 要る | 要らない | Access のチームのドメインとアプリの AUD タグ |
| `ALB_ARN`・`AWS_REGION` | 要らない | 要る（新設） | 署名を確かめる ALB と、公開鍵を取るリージョン |
| `GOOGLE_SERVICE_ACCOUNT_KEY_JSON` | 要る（新設） | 要る（新設） | Secrets Manager から渡す鍵の中身。起動時にファイルへ書き、`GOOGLE_SERVICE_ACCOUNT_KEY_PATH` に向ける |
| `APP_REVISION` | 要る（新設） | 要る（新設） | タスク定義のリビジョン。バックアップの記録用（GCP の `K_REVISION` の代わり） |
| `DB_*` | 同じ | 同じ | RDS の接続先。パスワードは Secrets Manager |

## 3. 作業一覧

### フェーズ 0：決めること（G1 までに）

- [ ] インフラのコード化の道具（Terraform か CDK か）。案：Terraform。構成 A・B を同じモジュールの変数違いで作りやすい
- [ ] AWS アカウント（既存の組織に入れるか、新しく作るか）と管理者
- [ ] searchAPI（`legalbridge-search-api`）も移すか。移さないなら `/internal/exports/*` だけを読む形にする
- [ ] Google でサービスアカウント鍵を発行できるか（組織ポリシー `iam.disableServiceAccountKeyCreation`）
- [ ] Drive 用の SA と Gmail の委任を受けている SA（`GMAIL_DELEGATION_SA`）が同じか。違うなら鍵が 2 つ要る
- [ ] Cognito の Google ログインと SA を置く GCP プロジェクト（移行後も残す）
- [ ] ドメインと DNS の管理先、RDS を Multi-AZ にするか
- [ ] Cloud SQL の PostgreSQL のバージョン・DB の大きさ・使っている拡張機能

### フェーズ 2：アプリの変更（足し算で）

- [ ] `AUTH_MODE=alb`：`alb-auth.ts`（新規）と `auth.ts`・`config.ts` への分岐。`cf-access.ts` と同じ形で、試験も足す（構成 B）
- [ ] `Dockerfile.aws`（新規）：起動時に `GOOGLE_SERVICE_ACCOUNT_KEY_JSON` を一時ファイルへ書いてから V3 を起動する。`Dockerfile.v3` は変えない
- [ ] `gmail-auth.ts`：メタデータサーバが無いときに、鍵が無いことが分かるエラーにする
- [ ] `routes.ts`：バックアップの記録で `APP_REVISION` を `K_REVISION` より先に読む
- [ ] `infra/aws/deploy-migrate.sh`（新規）：RDS に直接つないで `infra/v3/deploy-migrations.txt` の順に流す
- [ ] `infra/local/bin/ops.sh`：`SYNC_MODE=ssm`、`SYNC_MODE=export` の置き場を S3 に

### フェーズ 1・3：インフラ・CI/CD

- [ ] `infra/aws/`：共通（VPC・RDS・ECS・ECR・S3・Secrets Manager・Scheduler・CloudWatch）と、構成 A・B の入口
- [ ] `.github/workflows/`：試験（済み）→ イメージ作成 → ECR → DB 移行 → ECS へデプロイ
- [ ] 手順書：デプロイ・DB 移行・切替・切戻しの AWS 版（`docs/aws/` に足す）

### フェーズ 3・4：リハーサルと並行稼働

- [ ] `pg_dump -Fc -n v3` → RDS へ `pg_restore` → `infra/v3/003_grants.sql` → `090_verify.sql` と行数で検算（2 回）
- [ ] 外部連携を `dry_run` で確かめる。重い帳票で PDF の負荷を測る
- [ ] 構成 A・B それぞれで、ログイン・`/internal/*` の通し方・役割の判定を確かめる
- [ ] どちらの構成で本番を立てるかを決める（G2）

## 4. GCP 版との同期

GCP 版は毎日のように直っている。移植中も取り込み続ける。

```bash
git fetch upstream main
git merge upstream/main          # 衝突しにくいよう、AWS の変更は足し算にしてある
npm run typecheck:v3 && npm run test:v3
```

- 取り込みはこまめに（少なくとも週 1 回、切替前は毎日）
- `infra/v3/` に新しい SQL（`deploy-migrations.txt` に載ったもの）が入ったら、AWS 側の DB にも流す
- GCP 版で `auth.ts`・`config.ts`・`gmail-auth.ts`・`routes.ts` のバックアップ部分が変わったら、衝突しやすいので注意する
