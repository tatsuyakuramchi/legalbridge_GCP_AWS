# LegalBridge V3 の AWS 移植

GCP（Cloud Run・Cloud SQL）で動いている V3 と search-api を、AWS（ECS Fargate・RDS for PostgreSQL）へ移す。
入口の違う 2 つの構成を両方作り、どちらでも同じイメージ・同じ DB で動くようにする。

- 起点：GCP 版 `main` の `f39f9d84`（2026-12-12）。履歴ごと引き継いだ
- 起点の確認：`typecheck:v3` 通過、`test:v3` 2889 件すべて合格、`build:v3` 成功（2026-12-13）
- 移植計画の全体（費用・リスク・切替手順）は claude.ai の計画書にある。ここには作業に要ることだけを書く
- 手順書：デプロイ `runbook-deploy.md`・DB 移行 `runbook-migrate.md`・切替 `runbook-cutover.md`・切戻し `runbook-rollback.md`。
  インフラの立て方 `terraform.md`

## 0. 決まったこと（2026-12-13）

| 項目 | 決定 |
|---|---|
| インフラのコード化 | Terraform |
| search-api | V3 と一緒に AWS へ移す。コードは `services/search-api/` に取り込み済み |
| Google のサービスアカウント鍵 | 発行できない。**Workload Identity 連携**で、鍵なしに AWS から Google を使う（3 章） |
| AWS アカウント | これから作る |

## 1. 2 つの構成

```
A：Cloudflare あり
  ブラウザ・Slack・依頼者 ─▶ Cloudflare Access ─▶ Cloudflare Tunnel ─▶ cloudflared（ECS）─▶ 内部 ALB ─▶ ECS ─▶ RDS
                            （/internal/* と /health はログインなしで通す。ALB はインターネットに出さない）

B：Cloudflare なし
  ブラウザ・Slack・依頼者 ─▶ ALB（WAF）─┬─ 画面・API：Cognito でログイン（Google 連携）─▶ ECS ─▶ RDS
                                       └─ /internal/* と /health：ログインなしで ECS へ
```

| | A：Cloudflare あり | B：Cloudflare なし |
|---|---|---|
| ログイン | Cloudflare Access（Google かメールの確認コード） | Cognito のホストされた画面（Google Workspace を IdP にする） |
| V3 の `AUTH_MODE` | `cloudflare`（実装済み） | `alb`（新しく作る） |
| V3 が確かめるもの | `Cf-Access-Jwt-Assertion`（RS256、チームの公開鍵） | `x-amzn-oidc-data`（ES256、リージョンの公開鍵。署名した ALB の ARN も照合） |
| ALB に届いてよい通信 | cloudflared のタスクだけ（Cloudflare Tunnel。ALB は VPC の中。2026-12-13 に Tunnel に決めた：Cloudflare の IP の一覧を持たなくてよい） | どこからでも（WAF を付ける） |
| DNS | Cloudflare | Route 53 か今の管理先 |
| 費用の目安（記憶ベース） | Access は 50 人まで無料 | Cognito は月 1 万人程度まで無料 |

どちらも、Slack・定期実行・依頼者の資料提出が使う `/internal/*` はログインの外に置き、
V3 本体が Slack の署名・共有シークレット（`x-lb-webhook-token`）・署名付きリンクで守る（今と同じ）。
GCP 版の公開口 `legalbridge-v3-gateway` はどちらの構成でも使わない。
search-api から V3 への呼び出し（支払Excel発行）は VPC の中で直接届ける。

### 共通部分

| GCP | AWS |
|---|---|
| Cloud Run（V3・search-api） | ECS Fargate（V3 は 2 vCPU・4 GB から。Chromium で PDF を作るため。search-api も Chromium を使う） |
| Cloud SQL | RDS for PostgreSQL（同じメジャーバージョン・PITR 7 日・バックアップ 14 世代） |
| Secret Manager | Secrets Manager（タスク定義の `secrets` で環境変数として渡す） |
| Cloud Scheduler | EventBridge のルール（UTC の cron）+ API 送信先（`x-lb-webhook-token` を付ける）。Scheduler は API 送信先を呼べないのでルールを使う |
| Cloud Build・Artifact Registry | GitHub Actions（OIDC）・ECR。DB 移行は ECS の単発タスク |
| Cloud Monitoring | CloudWatch（アラーム 5 本を同じ名前で） |
| Cloud SQL Auth Proxy | SSM のポートフォワーディング（443 番だけで通る） |
| （バケットを作れなかった） | S3（予備系の写し・DB の書き出し・GCP の最終バックアップ） |
| 実行 SA（ADC） | Workload Identity 連携（ECS のタスクロール → Google のサービスアカウント） |

## 2. 環境変数

GCP 版の `infra/v3/cloudbuild.yaml` が渡しているものは、そのまま同じ名前で渡す。違うのは次だけ。

| 変数 | A | B | 中身 |
|---|---|---|---|
| `AUTH_MODE` | `cloudflare` | `alb` | |
| `CF_ACCESS_TEAM_DOMAIN`・`CF_ACCESS_AUD` | 要る | 要らない | Access のチームのドメインとアプリの AUD タグ |
| `ALB_ARN` | 要らない | 要る（新設） | 署名を確かめる ALB。公開鍵を取るリージョンは ARN から読む。形が正しくないと起動を止める |
| `AWS_REGION` | 要る | 要る | Workload Identity の署名に使う（ECS が自動で入れる） |
| `GOOGLE_WIF_AUDIENCE` | 要る（新設） | 要る（新設） | `//iam.googleapis.com/projects/<番号>/locations/global/workloadIdentityPools/<プール>/providers/<プロバイダ>` |
| `GOOGLE_WIF_SERVICE_ACCOUNT` | 要る（新設） | 要る（新設） | 連携した AWS のロールが最初になりすます SA（V3 の実行 SA の代わり） |
| `DRIVE_IMPERSONATE_SA` | 要る | 要る | Drive・Sheets を使う SA（既存の変数。予備系で使っているもの） |
| `GMAIL_DELEGATION_SA` | 要る | 要る | Gmail のドメイン全体委任を受けている SA（既存の変数） |
| `APP_REVISION` | 要る（新設） | 要る（新設） | タスク定義のリビジョン。バックアップの記録用（GCP の `K_REVISION` の代わり） |
| `DB_*` | 同じ | 同じ | RDS の接続先。パスワードは Secrets Manager |
| `PGSSLMODE`・`NODE_EXTRA_CA_CERTS` | 要る | 要る | RDS へ SSL でつなぐ（`verify-full` と RDS の CA 束のパス）。V3・search-api とも |

search-api も `AUTH_MODE`・`ALB_ARN`・`CF_ACCESS_*`・`GOOGLE_WIF_*`・`DRIVE_IMPERSONATE_SA` を同じ意味で読む（4 章）。

## 3. Google の認証：Workload Identity 連携

鍵を発行できないので、ECS のタスクロール（AWS の一時的な資格情報）を Google に渡して、
Google のサービスアカウントとして動く。V3 にはもともと「別の認証を元にして SA になりすます」
仕組みがあり（予備系の PC で人のログインを元にしているもの：`DRIVE_IMPERSONATE_SA`・
`GMAIL_DELEGATION_SA`・`googleLogin`）、その「元の認証」を Workload Identity に差し替える。

```
ECS のタスクロール（AWS STS の一時資格情報。コンテナの資格情報エンドポイントから取る）
  └▶ Google STS で交換（Workload Identity プール・AWS プロバイダ）
      └▶ GOOGLE_WIF_SERVICE_ACCOUNT になりすます（短期トークン）
          ├▶ DRIVE_IMPERSONATE_SA になりすまして Drive・Sheets を使う
          └▶ GMAIL_DELEGATION_SA で signJwt → ドメイン全体委任のトークン → Gmail
```

### アプリの変更

- `integrations/aws-wif.ts`（新規）：google-auth-library の `AwsClient` を、自前の資格情報の取り出し口
  （`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` から取る）で作る。ライブラリ既定の取り出し方は
  環境変数か EC2 のメタデータしか見ず、Fargate では使えないため。AWS SDK は足さない
- `integrations/factory.ts`：「元の認証」の口（今は `usesHumanLogin()` と `googleLogin`）に、
  Workload Identity を選べるようにする。Gmail の `adcToken`、Drive の `impersonateSource` がそこから取る
- `integrations/sale-ledger.ts`：今はなりすましに対応していないので、Drive と同じ形で足す
- 試験：資格情報エンドポイントの読み取り、`AwsClient` の組み立て、どの口が選ばれるか

### Google 側の設定（移行後も残す GCP プロジェクトで）

- Workload Identity プールと AWS プロバイダ（AWS のアカウント ID）。属性条件で ECS のタスクロールだけに絞る
- 連携した主体に、`GOOGLE_WIF_SERVICE_ACCOUNT` の `roles/iam.workloadIdentityUser`
- `GOOGLE_WIF_SERVICE_ACCOUNT` に、`DRIVE_IMPERSONATE_SA` と `GMAIL_DELEGATION_SA` の
  `roles/iam.serviceAccountTokenCreator`
- Drive のフォルダ・売上台帳のスプレッドシートは、今と同じ SA に共有したまま（変えない）

## 4. search-api

`services/search-api/`（取り込み元：`LegalBridge_AI_GCP` の `release/api` `5f47544`）。
GCP の構成（下の変数がどれも未設定）では、これまでどおりに動く。

| 箇所 | GCP | AWS（対応済み） |
|---|---|---|
| 入口の確かめ方（`src/lib/iap.ts` → `src/lib/edgeAuth.ts`） | IAP の JWT | `AUTH_MODE=alb`（ALB の `x-amzn-oidc-data`）か `cloudflare`（`Cf-Access-Jwt-Assertion`）。`verifyIap()` の入口で切り替えるので、既存のミドルウェアはそのまま |
| 署名なしの `x-goog-authenticated-user-email` | IAP が付けるので信じる | **読まない**（AWS では誰でも付けられる）。`iapEmailHeader()` に寄せた。統合の操作者の記録（`entityMerge.ts`）も同じ |
| ログインを必須にするか（`IAP_ENFORCE`） | `true` のときだけ | `AUTH_MODE` があれば既定で必須（`IAP_ENFORCE=false` と書いたときだけ緩める） |
| Drive の読み取り（`src/lib/driveReadonly.ts`） | ADC | Workload Identity。`DRIVE_IMPERSONATE_SA` があればなりすます（V3 と同じ） |
| V3 の呼び出し（`src/services/v3PaymentExport.ts`） | Cloud Run の ID トークンを付ける | `GOOGLE_WIF_AUDIENCE` があれば付けない。`V3_INTERNAL_URL` は VPC の中の宛先（ECS Service Connect など）、`V3_WEBHOOK_TOKEN` は今と同じ |
| DB（`src/lib/db.ts`） | `INSTANCE_CONNECTION_NAME` でソケット | `DB_HOST` などを設定。SSL は `PGSSLMODE=verify-full` と `NODE_EXTRA_CA_CERTS`（RDS の CA 束）。コードの変更なし |
| 起動時の点検（`server.ts`） | なし | `AUTH_MODE` があるのに `ALB_ARN`・`CF_ACCESS_*` が足りなければ起動を止める |

検証の本体（`src/lib/aws/alb-auth.ts`・`cf-access.ts`・`aws-wif.ts`）は V3 のファイルの写し。
search-api は別の npm パッケージなので写しを置き、CI で中身が同じかを `cmp` で確かめる。
**V3 側を直したら写しも直す。** search-api の試験は `npm test`（`src/lib/edgeAuth.test.ts`）。

**ALB の振り分け（Terraform で書く）：** ヘルスチェックは `/api/status`。
ログインの外に置く必要がありそうなのは、機械が呼ぶ口（`/slack/*` は Slack の署名、
`/api/contract-check/*`・`/api/contracts/*`・`/api/rpt/*`・`/api/staff/role` は `X-LB-PORTAL-SECRET`）。
今どこから呼ばれているか（GAS・admin-ui・Slack アプリの宛先）を確かめてから決める。

**確認が要ること：** search-api の SQL はスキーマ名を書かずに `public` の表を読んでいる。
GCP 版の `infra/v3/203_retire_v2_schema.sql` は `public` の旧表を `legacy_v2` へ移すもの。
流したかどうかはリポジトリからは分からない（Cloud SQL Studio で手で流す SQL）。
流していれば、コードを直さずに `PGOPTIONS="-c search_path=legacy_v2,public"` で読める
（`DB_*` で接続するとき。pg が環境変数を読む）。DB 移行で移す範囲もこれで決まる。

## 4.5 DB：移行と予備系の同期

### デプロイのたびの DB 移行（GCP 版の Cloud Build の migrate の段の代わり）

| ファイル | 役目 |
|---|---|
| `infra/aws/migrate/Dockerfile` | 移行の単発タスクのイメージ。psql 17・`infra/v3` の SQL・RDS の CA 束。アプリのイメージとは分ける |
| `infra/aws/deploy-migrate-ecs.sh` | タスクの中で動く。`MIGRATE=on` のときだけ、SSL（既定 `verify-full`）で RDS につなぎ `infra/v3/deploy-migrate.sh` を流す |
| `infra/aws/run-migrate-task.sh` | GitHub Actions から呼ぶ。`aws ecs run-task` で起動し、終わるまで待ち、ログを出し、失敗なら止める |

流す SQL と順番（`catchup_schema.sql` → `deploy-migrations.txt`、控えは `lb_ops.deploy_migrations`）は GCP 版と同じ。
タスク定義では `PGHOST`・`PGDATABASE`・`PGUSER` を環境変数、`PGPASSWORD` を Secrets Manager から渡す
（RDS が管理するシークレットなら `<ARN>:password::`）。**v3 スキーマの無い DB には流せない**ので、先に下の初回の移し替えを済ませる。

### 切替のとき 1 回だけ：Cloud SQL → RDS（`infra/aws/initial-load.sh`）

**写す元は 2 つ**（2026-12-13 決定）：V3 は PC のローカル DB（予備系。一番新しい）、search-api の旧表（`legacy_v2`）は GCP の Cloud SQL（search-api が GCP で書いている）。予備系で書き込み中でも写せる
（記録の引き金 `zz_backup_capture` は入れない。id・予備系の文書番号はそのまま）。手順は `runbook-cutover.md`。

拡張機能をそろえる → `v3` と `lb_ops` を `pg_dump -Fc`（元は読み取り専用）→ ランタイムロールが無ければ作る →
`pg_restore` → `003_grants.sql` → `ANALYZE` → 表ごとの行数を元と先で突き合わせる（1 つでも違えば失敗）。
先に同じスキーマがあれば上書きせずに止まる。search-api が読む旧表（`legacy_v2`）は Cloud SQL から別に写す（`SCHEMAS=legacy_v2`。4 章）。
両方へ届く ops-aws コンテナ（Cloud SQL Auth Proxy と SSM の両方が入っている）で流すのが楽。
その後、移行タスクを 1 回流して「今回 0 本」で終わることを確かめる。同期用の読み取りロール
（`infra/local/sql/backup_role.sql`）も RDS で流す。

### 予備系の同期（`infra/local`）

| | GCP | AWS |
|---|---|---|
| コンテナ | `ops` | `ops-aws`（`ops` と同じことができ、AWS CLI・Session Manager プラグイン・RDS の CA 束を足したもの） |
| ログイン | `docker compose run --rm login` | `docker compose run --rm ops-aws aws-login`（IAM Identity Center。設定とキャッシュは `keys/aws/`） |
| つなぎ方 | `SYNC_MODE=proxy`（3307）か `export`（443） | `SYNC_MODE=ssm`（SSM のポート転送。443 だけで届く） |
| `.env` に足すもの | | `SSM_TARGET`（中継のインスタンス ID）・`RDS_HOST`・`AWS_PROFILE`・`AWS_REGION` |

`ops sync`・`ops sql-prod` は `SYNC_MODE=ssm` でそのまま動く。SSM 越しは宛先が 127.0.0.1 になるので、
証明書は CA だけを確かめる（`RDS_SSLMODE=verify-ca`）。SSM は 443 番だけで届くので、GCP 版の `export`
（バケットを経由する方式）に当たるものは作らない。

**まだ対応していないこと：** 予備系のアプリが平時に RDS（primary）へ直接つなぐ経路と、`ops failback` で RDS へ
持ち帰る経路。どちらも SSM の転送を常に張る口と、primary 側だけ SSL にする設定（`PRIMARY_DB_SSLMODE`。V3 の
`db/target.ts`・`db/pool.ts`）が要る。予備系の運用を AWS へ移すときに足す。

### 確かめたこと（2026-12-13、手元の Docker）

- 移行のイメージを作り、ローカル版と同じ手順で作った DB に流す → 21 本流れる
- `initial-load.sh`：元 → SSL の先へ 74 表・行数一致。2 回目は「もうスキーマがある」で止まる。ランタイムロールで読める
- 先で移行タスクを流す → 「今回 0 本」。`verify-full` は RDS 以外の証明書を断る
- ops-aws のイメージ（AWS CLI 2.22.35・Session Manager プラグイン・Proxy・psql 17）が動く
- `SYNC_MODE=ssm` の `ops sync`・`ops sql-prod`（SSM の代わりに socat で転送）：SSL・読み取り専用でつながり、手元へ入る。
  `SYNC_MODE=proxy` もこれまでどおり動く
- 本物の AWS（ECS・RDS・SSM）ではまだ動かしていない

## 5. 作業一覧

### フェーズ 0：決めること（G1 までに）

- [x] インフラのコード化の道具：Terraform
- [x] search-api も移す
- [x] Google の SA 鍵は発行しない → Workload Identity 連携
- [ ] AWS アカウントを作る（管理者・請求先・ルートの MFA）
- [ ] 移行後も残す GCP プロジェクト（Workload Identity プール・SA・Cognito 用の OAuth クライアントを置く）
- [ ] search-api が読んでいる表と、本番の `public`・`legacy_v2` の状態（2026-12-13：ローカルは 203 を流して `legacy_v2` へ 21 個移した。search-api は GCP で使っているので、旧表は Cloud SQL から写す。Cloud SQL でも 203 を流す：`runbook-cutover.md` 1.5）
- [ ] ドメインと DNS の管理先、RDS を Multi-AZ にするか
- [ ] Cloud SQL の PostgreSQL のバージョン・DB の大きさ・使っている拡張機能

### フェーズ 2：アプリの変更（足し算で）

- [x] Workload Identity：`aws-wif.ts`（新規）・`factory.ts`・`sale-ledger.ts`（3 章）。起動時の点検 `aws-startup.ts`（新規）
- [x] `AUTH_MODE=alb`：`alb-auth.ts`（新規）と `auth.ts`・`config.ts` への分岐。`cf-access.ts` と同じ形で、試験も足す（構成 B）
- [x] `gmail-auth.ts`：メタデータサーバが無いときに、何が足りないか分かるエラーにする
- [x] `routes.ts`：バックアップの記録で `APP_REVISION` を `K_REVISION` より先に読む
- [x] search-api：Workload Identity・入口の確かめ方・V3 の呼び方（4 章）
- [x] DB 移行：`infra/aws/migrate/Dockerfile`・`deploy-migrate-ecs.sh`・`run-migrate-task.sh`、初回の移し替え `initial-load.sh`（4.5 章）
- [x] `infra/local/bin/ops.sh`：`SYNC_MODE=ssm`・`aws-login`、`ops-aws` コンテナ（4.5 章）
- [ ] 予備系のアプリ → RDS（primary）の経路と `ops failback` の RDS 対応（`PRIMARY_DB_SSLMODE`）

### フェーズ 1・3：インフラ・CI/CD

- [x] `infra/aws/terraform/`：共通（VPC・RDS・ECS・ECR・S3・Secrets Manager・定期実行・CloudWatch・SSM の中継・GitHub の OIDC）と、構成 A・B の入口（`docs/aws/terraform.md`）。validate・mock の試験まで。本物の AWS では未実行
- [x] Google 側の Workload Identity の設定も Terraform で書く（`envs/google`）
- [x] `.github/workflows/deploy-aws.yml`：試験 → イメージ作成 → ECR → DB 移行 → ECS へデプロイ（`docs/aws/terraform.md` 6 章。実際の AWS では未実行）
- [x] 手順書：`runbook-deploy.md`（デプロイ）・`runbook-migrate.md`（DB 移行）・`runbook-cutover.md`（切替）・`runbook-rollback.md`（切戻し）。本物の AWS では未実行。切戻しのデータの写し戻し（RDS → Cloud SQL）は手元の Docker で確認

### フェーズ 3・4：リハーサルと並行稼働

- [ ] `pg_dump -Fc` → RDS へ `pg_restore` → `infra/v3/003_grants.sql` → `090_verify.sql` と行数で検算（2 回）
- [ ] 外部連携を `dry_run` で確かめる。重い帳票で PDF の負荷を測る
- [ ] Workload Identity で Drive 保存・Gmail 送信・売上台帳の読み取りが通ることを確かめる
- [ ] 構成 A・B それぞれで、ログイン・`/internal/*` の通し方・役割の判定を確かめる
- [ ] どちらの構成で本番を立てるかを決める（G2）

## 6. GCP 版との同期

GCP 版は毎日のように直っている。移植中も取り込み続ける。

```bash
git fetch upstream main
git merge upstream/main          # 衝突しにくいよう、AWS の変更は足し算にしてある
npm run typecheck:v3 && npm run test:v3
```

- 取り込みはこまめに（少なくとも週 1 回、切替前は毎日）
- `infra/v3/` に新しい SQL（`deploy-migrations.txt` に載ったもの）が入ったら、AWS 側の DB にも流す
- GCP 版で `auth.ts`・`config.ts`・`integrations/factory.ts`・`gmail-auth.ts`・`routes.ts` のバックアップ部分が
  変わったら、衝突しやすいので注意する
- search-api は取り込み元が止まっているので、同期はしない（直すならこのリポジトリで直す）
