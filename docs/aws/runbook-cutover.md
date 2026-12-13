# AWS 版 手順書：GCP → AWS の切替

本番を GCP（Cloud Run・Cloud SQL）から AWS（ECS・RDS）へ移す手順。**練習（2 回）→ 前日 → 当日 → 切替後**の順。
構成 A（Cloudflare）・B（Cognito）で違うところは、その都度書く。

**データの元は 2 つ**（2026-12-13 決定）：

| 中身 | 元 | 理由 |
|---|---|---|
| V3（`v3`・`lb_ops`） | **PC のローカル DB（予備系）** | ローカルが一番新しい。GCP の本番にローカルより新しい書き込みは無い |
| search-api の旧表（`legacy_v2`） | **GCP の Cloud SQL** | search-api は GCP で動いていて、Cloud SQL に書いている。ローカルの `legacy_v2` は古い |

GCP（Cloud Run・Cloud SQL）は、書き込みと定期実行を止めて、そのまま残す。

作業する場所（ops-aws コンテナ）と名前の一覧は `runbook-deploy.md` 0 章。戻すときは `runbook-rollback.md`。

> **まだ一度も通していない手順**（2026-12-13 時点）。練習で違ったところを、その場でこの手順書に直す。
> データの移し替え（`infra/aws/initial-load.sh`）と、その逆向き（切戻し）は手元の Docker で確かめてある。

---

## 0. 考え方

- **切替 = ローカルの中身を 1 回だけ RDS へ写し、利用者の行き先を替える。** 両方へ同時に書く期間は作らない
- ローカル（予備系）は消さずに**読み取り専用で残す**（いざというときの戻り先）。GCP も読み取り専用のまま残す
- ローカルが予備系で書き込み中（`ops backup-begin` の後）でもそのまま写せる。記録の引き金は写さない。
  id（10 億番台）と予備系で振った文書番号（9000 番台）はそのまま写り、AWS では本番の連番がそれを数えずに続く
- 書き込みが止まっている時間（当日 3.2 から 3.10 まで）は、練習で測った時間＋余裕。DB が数 GB までなら 1 時間ほどの見込み
- **戻れる点**：AWS で書き込みを始める（3.10）までは、ローカルの読み取り専用を解くだけで戻れる（`runbook-rollback.md` 1 章）。
  それより後は、AWS で書いた分をローカルへ写し戻す（同 2 章）

## 0.1 始める前に決まっていること（足りなければ日を決めない）

- [ ] 構成 A・B のどちらで出すか（`README.md` 5 章の G2）
- [x] **GCP の本番に、ローカルに無い書き込みが無い**（2026-12-13 確認。当日も 3.3 で確かめる）
- [ ] **Cloud SQL の旧表を `legacy_v2` へ移した**（1.5。前もって 1 回）
- [ ] **RDS の PostgreSQL のメジャーバージョン**がローカル（17）と同じ（`db_engine_version` の既定 17）。
      写し戻しは「先が元より新しいか同じ」でしか流せない
- [ ] search-api を呼んでいるもの（GAS・admin-ui・Slack アプリ）の宛先の一覧と、変える人
- [ ] 当日の作業者 2 人（打つ人・読み上げて確かめる人）と、利用者への告知

---

## 1. 準備と練習（2〜3 週間前から）

### 1.1 AWS を立てる

`terraform.md` 3 章の 1〜8（9 の「動かす」はまだ）。`v3_desired_count`・`search_api_desired_count` は 0、`jobs_enabled = false` のまま。
GitHub Actions のデプロイを設定し、1 回流しておく（`terraform.md` 6 章。イメージが入る）。

### 1.2 GCP の設定を写す

**環境変数**（Cloud Shell で）：今の値を tfvars の形で出す。Terraform が決めるもの（DB・入口・SSL）と、切替で変わるものは除く。

```bash
gcloud run services describe legalbridge-v3 --region=asia-northeast1 --project=legalbridge-488506 --format=json \
| jq -r '.spec.template.spec.containers[0].env[] | select(.value != null)
         | select(.name | IN("NODE_ENV","PORT","DB_SCHEMA","DB_HOST","DB_PORT","DB_NAME","DB_USER","DB_POOL_MAX",
                             "AUTH_MODE","CHROMIUM_PATH","GIT_SHA","READ_ONLY","PUBLIC_BASE_URL") | not)
         | "  \(.name) = \(.value | @json)"'
```

出たものを `v3_environment = { … }` に入れ、次を足す・替える：

| 変数 | 練習の間 | 当日から |
|---|---|---|
| `PUBLIC_BASE_URL` | `https://<app_hostname>` | 同じ |
| `SLACK_MODE`・`GMAIL_MODE`・`CLOUDSIGN_MODE`・`BACKLOG_MODE` | `dry_run`（**外へ送らない**。GCP と二重に送らないため） | GCP と同じ値（`live` など） |
| `DRIVE_IMPERSONATE_SA` | Workload Identity で使う SA（`README.md` 3 章） | 同じ |

search-api も同じように（サービス名は GCP のもの）。`search_api_environment` に入れる。

**シークレット**：今どのシークレットを読んでいるか。

```bash
gcloud run services describe legalbridge-v3 --region=asia-northeast1 --project=legalbridge-488506 --format=json \
| jq -r '.spec.template.spec.containers[0].env[] | select(.valueFrom) | "\(.name) = \(.valueFrom.secretKeyRef.name)"'
```

`DB_PASSWORD` 以外を `v3_secret_names` に同じ名前で足し、`terraform apply`（箱ができる）。値は**同じものを**入れる
（違う値にすると、配った資料アップロードのリンク・CloudSign の webhook の URL・Slack の署名が通らなくなる）。
特に `WEBHOOK_TOKEN`・`UPLOAD_SIGNING_SECRET` は必ず同じ値。

値の写し方：GCP の Cloud Shell で `gcloud secrets versions access latest --secret=<名前>` で出し、AWS のコンソール
（Secrets Manager → そのシークレット → 「シークレットの値を取得する」→「編集」）に貼る。チャット・メモには貼らない。
`DB_PASSWORD`（`legalbridge-v3-runtime-db-password`）だけは、RDS で新しく作るので新しい値でよい（1.3）。

### 1.3 RDS のロール

`legalbridge_v3_runtime` は `initial-load.sh` が作る（`RUNTIME_PASSWORD` に `legalbridge-v3-runtime-db-password` と同じ値）。
search-api のロールと、予備系の同期のロール（`infra/local/sql/backup_role.sql`）は、練習 1 回目の後に RDS で作る（`runbook-migrate.md` 5.2 の psql で）。
どちらも、スキーマを入れ直すたびに GRANT を流し直す（3.7）。

### 1.4 Google（Workload Identity）

`envs/google` を apply し、`google_wif_audience`・`google_wif_service_account` を `envs/prod` に入れて apply。
確かめるのは練習の中（1.6 の 6）。

### 1.5 Cloud SQL の旧表を `legacy_v2` へ（前もって 1 回。練習の前に）

AWS の search-api は旧表を `legacy_v2` で読む（`PGOPTIONS=-c search_path=legacy_v2,public`）。写す元の Cloud SQL でも
`public` から `legacy_v2` へ移しておく（ローカルで流したのと同じ `infra/v3/203_retire_v2_schema.sql`）。
**GCP の search-api を先に直してから移す**（逆にすると、移した瞬間に search-api が表を見失う）。

1. GCP の search-api に `search_path` を入れる（Cloud Shell。表がまだ `public` にあっても、そのまま読める）：

   ```bash
   gcloud run services update <search-api のサービス名> --region=asia-northeast1 --project=legalbridge-488506 \
     --update-env-vars="^|^PGOPTIONS=-c search_path=legacy_v2,public"
   ```

   - [ ] search-api の画面・API が今までどおり動く

2. Cloud SQL で 203 をお試しで流す（Cloud SQL Studio に貼るか、ops-aws の 5433 番の psql で。何も変えない）：
   `infra/v3/203_retire_v2_schema.sql` をそのまま流し、「お試し：書き込みは取り消しました」と、移す一覧（21 個前後）を確かめる。
   「止めました」と出たら理由を見る（V2 のサービスがまだつないでいる等）
3. `dry := false` にして流す（「書き込みました」）
4. search-api のロールが `legacy_v2` を使えるようにする（表の権限は表と一緒に移るが、スキーマの権限は要る。
   search-api は起動時に表を作ることがあるので `CREATE` も）：

   ```sql
   GRANT USAGE, CREATE ON SCHEMA legacy_v2 TO "<search-api の DB ユーザー>";
   ```

   - [ ] search-api の画面・API がまた今までどおり動く（取引先の一覧・検索など、旧表を読むもの）

戻すときは `infra/v3/203_retire_v2_schema_rollback.sql`（`legacy_v2` の表を `public` へ戻す）。

### 1.6 練習（2 回。本番を止めずに）

ローカルは動いたまま写す。**夜など書き込みの少ない時間に**流すと行数が合いやすい。時間を測る。

1. ops-aws の中で、RDS への口を張る（2 章「口の張り方」）
2. `initial-load.sh` を 2 回流す（当日 3.6 と同じ。1 回目に `RUNTIME_PASSWORD` を付ける）。**かかった時間を控える**。
   書いている最中なら行数が合わないことがある（練習ではそれでよい）
3. 移行タスクを流し、「今回 0 本」で終わることを確かめる（`runbook-migrate.md` 3.1）
4. `v3_desired_count = 1`・`search_api_desired_count = 1` で apply → Actions で deploy-aws を手で流す
5. 画面で確かめる：ログイン（構成 A は Cloudflare Access、B は Cognito）・役割（管理者・法務・依頼者）・主な一覧・
   案件を開く・PDF を 1 枚作る
6. 外部連携を `dry_run` で：Drive 保存・Gmail・売上台帳の読み取りが「送る直前まで」通る（Workload Identity の確認）。
   定期実行は手で 1 回叩く：

   ```bash
   curl -sS -X POST -H "x-lb-webhook-token: $(aws secretsmanager get-secret-value --secret-id legalbridge-v3-webhook-token --query SecretString --output text)" \
     https://<app_hostname>/internal/jobs/flow-notice
   ```

7. 重い帳票で PDF の時間を測る（Cloud Run と比べて遅すぎないか）
8. 片付け：`desired_count` を 0 に戻して apply。RDS のスキーマは消す（3.5）か、2 回目の練習まで残す

2 回目は、1 回目で直した手順で、当日と同じ順に通す。**2 回目の時間 × 1.5 を当日の停止時間にする。**

---

## 2. 口の張り方（練習・当日・切戻しで共通）

ops-aws の中で（`runbook-deploy.md` 0 章）。

| 相手 | 届き方 | 宛先 |
|---|---|---|
| ローカル DB | 同じ docker compose の中なので張らなくてよい | `db:5432`、`postgres`、パスワードは中の `$PGPASSWORD`（`.env` の `LOCAL_DB_PASSWORD`） |
| RDS | SSM のポート転送 | `127.0.0.1:5434` |
| Cloud SQL（旧表を写す・3.3 の確かめ） | Cloud SQL Auth Proxy（認証は予備系と同じ `keys/adc.json`） | `127.0.0.1:5433` |

```bash
aws ssm start-session --target "$SSM_TARGET" --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters "host=$RDS_HOST,portNumber=5432,localPortNumber=5434" > /tmp/ssm.log 2>&1 &
cloud-sql-proxy --credentials-file=/keys/adc.json --quota-project legalbridge-488506 --port 5433 \
  legalbridge-488506:asia-northeast1:legalbridge-db > /tmp/proxy.log 2>&1 &
sleep 5; pg_isready -h 127.0.0.1 -p 5434; pg_isready -h db -p 5432; pg_isready -h 127.0.0.1 -p 5433   # 3 つとも accepting connections
RDS_PW=$(aws secretsmanager get-secret-value --secret-id "<rds_master_user_secret_arn>" --query SecretString --output text | jq -r .password)
read -rsp "Cloud SQL の postgres のパスワード: " CSQL_PW; echo
```

`SSM_TARGET`・`RDS_HOST` は `.env`（`terraform output ssm_target`・`rds_endpoint`）。Proxy のトークンは約 1 時間で切れる。

---

## 3. 当日

時刻は控えながら進める（後で切戻しの判断に使う）。`[ ]` は 2 人で読み合わせる。

### 3.0 前日まで

- [ ] 利用者へ告知（止まる時間・新しい URL）
- [ ] **コードをそろえる**：ローカルの app を作った版（PC の `legalbridge_GCP_V2` の `git log -1`）を AWS の `main` に取り込み済みで、
      AWS でもデプロイ済み。ローカルの DB も同じ版の移行が当たっている（`docker compose run --rm ops upgrade` を済ませてある）
- [ ] GCP のデプロイを止める：Cloud Build のトリガー `legalbridge-v3-deploy` を無効にする（コンソール。リージョンは global）。
      以後、GCP 版の `main` に入れても GCP には出ない（GCP のデプロイは `READ_ONLY` を `_READ_ONLY` の値で上書きするので、
      走ると 3.3 の読み取り専用が外れる）
- [ ] tfvars を当日の値に（1.2 の「当日から」。外部連携の `*_MODE` を GCP と同じに）。**まだ apply しない**
- [ ] RDS に練習のスキーマが残っていれば、3.5 を前日に済ませてよい
- [ ] GitHub の `AWS_DEPLOY_ENABLED` を `false` に（当日の作業中に main へ入っても動かないように。3.9 で手で流す）

### 3.1 開始

- [ ] 開始の告知（Slack など）

### 3.2 GCP の定期実行を止める（Cloud Shell。GCP が動いていれば）

**止める前の状態を控える**（戻すときに、動いていたものだけを戻すため）。

```bash
R=asia-northeast1; P=legalbridge-488506
gcloud scheduler jobs list --location=$R --project=$P --format='value(name.basename(), state)' | tee ~/scheduler-before-cutover.txt
awk '$2=="ENABLED"{print $1}' ~/scheduler-before-cutover.txt | grep -E '^legalbridge-v3' \
  | xargs -r -n1 gcloud scheduler jobs pause --location=$R --project=$P
gcloud scheduler jobs list --location=$R --project=$P --format='value(name.basename(), state)'   # PAUSED になったこと
```

### 3.3 書き込みを止める（ローカルと GCP）

**ローカル**（PC の PowerShell、`infra\local` で）：`.env` を `READ_ONLY=true` にして

```powershell
docker compose up -d app
```

- [ ] ローカルの画面に「読み取り専用」が出る

**GCP**（Cloud Shell）：今の値を控えてから止める（戻すとき、元の値に戻す）。

```bash
gcloud run services describe legalbridge-v3 --region=$R --project=$P --format=json \
  | jq -r '.spec.template.spec.containers[0].env[] | select(.name=="READ_ONLY") | .value' | tee ~/readonly-before-cutover.txt
gcloud run services update legalbridge-v3 --region=$R --project=$P --update-env-vars=READ_ONLY=true
```

search-api は環境変数が無いので、DB のロールで止める（Cloud SQL に postgres でつないで。2 章の 5433 番か Cloud SQL Studio）：

```sql
ALTER ROLE "<search-api の DB ユーザー>" SET default_transaction_read_only = on;
```

そのあと search-api に新しいリビジョンを作り、つなぎ直させる（`gcloud run services update <search-api> --region=$R --update-env-vars=CUTOVER=$(date +%s)`）。

- [ ] GCP の V3 の画面で「読み取り専用」が出る

**GCP にローカルより新しい書き込みが無いか**（0.1）。Cloud SQL（5433）とローカル（`db`）の両方で流し、Cloud SQL の方が新しくないこと：

```sql
SELECT max(occurred_at) AS last_event, count(*) FILTER (WHERE occurred_at > now() - interval '30 days') AS last_30d
  FROM v3.audit_events WHERE actor NOT LIKE 'sql:%';
```

ローカルが予備系で書き込み中なら、`docker compose run --rm ops backup-status` の「写しの時点」より後に、Cloud SQL で
画面からの書き込み（`audit_events`）が無いこと。あれば**止める**（写すとその分が失われる）。

### 3.4 バックアップ

- ローカル：3.6 が取る `load.dump` がそのままバックアップになる（`infra\local\dumps\cutover-…`）。ローカルの DB 自体も触らない
- Cloud SQL（Cloud Shell。GCP を残すので念のため）：
  `gcloud sql backups create --instance=legalbridge-db --project=$P --description="before-aws-cutover"`

### 3.5 RDS の練習のスキーマを消す（ops-aws。2 章の口を張ってから）

**消す先が RDS であることを確かめてから**（5434 番 = SSM 越しの RDS）。

```bash
PGPASSWORD="$RDS_PW" psql "host=127.0.0.1 port=5434 dbname=legalbridge user=postgres_admin sslmode=verify-ca sslrootcert=/etc/ssl/certs/rds-global-bundle.pem" \
  -c "SELECT current_setting('rds.force_ssl', true) AS rds_force_ssl, current_user" 
```

`rds_force_ssl` が `1`（RDS にしか無い設定）・`current_user` が `postgres_admin` なら RDS。確かめてから消す：

```bash
PGPASSWORD="$RDS_PW" psql "host=127.0.0.1 port=5434 dbname=legalbridge user=postgres_admin sslmode=verify-ca sslrootcert=/etc/ssl/certs/rds-global-bundle.pem" \
  -c "DROP SCHEMA IF EXISTS v3 CASCADE" -c "DROP SCHEMA IF EXISTS lb_ops CASCADE" -c "DROP SCHEMA IF EXISTS legacy_v2 CASCADE"
```

### 3.6 データを写す（ops-aws）

**1 回目：ローカル → RDS**（`v3`・`lb_ops`。ローカルの `legacy_v2` は古いので写さない）

```bash
SRC_HOST=db SRC_PORT=5432 SRC_USER=postgres SRC_PASSWORD="$PGPASSWORD" SRC_SSLMODE=disable \
DST_HOST=127.0.0.1 DST_PORT=5434 DST_USER=postgres_admin DST_PASSWORD="$RDS_PW" DST_SSLMODE=verify-ca \
RUNTIME_PASSWORD="<legalbridge-v3-runtime-db-password の値>" SCHEMAS="v3 lb_ops" \
OUT=/dumps/cutover-$(date +%Y%m%d) /aws/initial-load.sh
```

- [ ] 最後に「一致しました（N 表、M 行）」。合わなければ**止める**：ローカルで書き込みが残っていた。3.3 を見直し、
      RDS のスキーマを消して（3.5）やり直す
- [ ] 予備系で書き込み中なら「予備系の記録の引き金 N 個は入れない」「予備系の記録 …の分も含めて写す」と出る（正しい）

**2 回目：Cloud SQL → RDS**（`legacy_v2`。search-api の旧表。1.5 で移してあること）

```bash
SRC_HOST=127.0.0.1 SRC_PORT=5433 SRC_USER=postgres SRC_PASSWORD="$CSQL_PW" SRC_SSLMODE=disable \
DST_HOST=127.0.0.1 DST_PORT=5434 DST_USER=postgres_admin DST_PASSWORD="$RDS_PW" DST_SSLMODE=verify-ca \
SCHEMAS=legacy_v2 OUT=/dumps/cutover-legacy-$(date +%Y%m%d) /aws/initial-load.sh
```

- [ ] こちらも「一致しました」。合わなければ GCP の search-api の書き込みが残っていた（3.3 の search-api のロール）
- [ ] 取ったファイル（`/dumps/cutover-…/load.dump`）は PC の `infra/local/dumps/` に残る。切替が落ち着くまで消さない

### 3.7 RDS のロールの権限

スキーマを入れ直したので、v3 を読むロールの GRANT を流し直す（ランタイムロールは 3.6 が済ませている）。

- [ ] 予備系の同期ロール：`infra/local/sql/backup_role.sql` の `GRANT`・`ALTER DEFAULT PRIVILEGES` の行（`CREATE ROLE` は初回だけ）
- [ ] search-api のロール：`legacy_v2` を読み書きできるように（`initial-load.sh` は権限を持ち込まない）

  ```sql
  GRANT USAGE, CREATE ON SCHEMA legacy_v2 TO "<search-api の DB ユーザー>";
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA legacy_v2 TO "<search-api の DB ユーザー>";
  GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA legacy_v2 TO "<search-api の DB ユーザー>";
  ```

  （search-api は起動時に `CREATE TABLE IF NOT EXISTS` を流すので `CREATE` も要る。v3 の権限も付けているなら、それも）

### 3.8 移行タスク

- [ ] `runbook-migrate.md` 3.1 で流し、「今回 0 本」（同じ版なので何も流れない。流れたら版がずれている。止めて相談）

### 3.9 AWS を動かす

1. tfvars を `v3_desired_count = 1`・`search_api_desired_count = 1`（`jobs_enabled` はまだ false）にして `terraform apply`
2. GitHub の `AWS_DEPLOY_ENABLED` を `true` に戻し、Actions で deploy-aws を手で流す（当日の環境変数が入る）
3. [ ] 緑になる。`curl https://<app_hostname>/health` の `database` がつながっている・`readOnly` が false
4. `readOnly` が true なら（前に切戻しをして、最新の版に `READ_ONLY=true` が残っている）：
   `runbook-deploy.md` 4.3 の `READ_ONLY=false` を流す。search-api も、RDS のロールに
   `default_transaction_read_only` が残っていれば `ALTER ROLE "<search-api の DB ユーザー>" RESET default_transaction_read_only;`

### 3.10 確かめる（ここが戻れる点）

- [ ] ログイン・役割（管理者・法務・依頼者の 3 人で）
- [ ] 主な一覧の件数がローカルと同じ（案件・文書・取引先など。ローカルは読み取り専用で開ける）
- [ ] PDF を 1 枚作る・Drive に保存される
- [ ] 影響の小さい書き込みを 1 回（自分宛てのメモ・テスト用の下書きなど）

**ここで決める。** 通らなければ `runbook-rollback.md` 1 章（ローカルの読み取り専用を解くだけ）。
通ったら、ここから先は AWS に書き込みが入る。

### 3.11 外から届く口を AWS へ

Slack・資料アップロードのリンク・CloudSign の webhook は、今は GCP の口（`legalbridge-v3-gateway`）に届いている。
**口の行き先を AWS に替える**のが一番少ない手数（Slack・CloudSign の設定を当日は触らなくてよい。配ったリンクもそのまま使える）。

先に 3.2 で GCP の定期実行が止まっていることをもう一度確かめる（口の行き先を替えると、GCP の定期実行が AWS を叩いてしまう）。

Cloud Shell で：

```bash
gcloud run services describe legalbridge-v3-gateway --region=$R --project=$P --format=json \
  | jq -r '.spec.template.spec.containers[0].env[] | select(.name=="UPSTREAM") | .value' | tee ~/gateway-upstream-before.txt
gcloud run services update legalbridge-v3-gateway --region=$R --project=$P --update-env-vars=UPSTREAM=https://<app_hostname>
```

- [ ] Slack で `/法務依頼` を開ける（AWS のログに届く：`aws logs tail /ecs/legalbridge/v3 --since 5m`）
- [ ] 資料アップロードの既存のリンクを 1 つ開ける

口を経由できないとき（AWS 側で 403・404 になる）は、Slack の Request URL を `https://<app_hostname>/internal/slack/commands`・
`…/interactions` に、CloudSign の webhook を `https://<app_hostname>/internal/webhooks/cloudsign?key=…` に直接替える
（`docs/v3-gateway.md`・`docs/v3-mail-cloudsign.md` と同じ形）。

### 3.12 定期実行を AWS で動かす

- [ ] `jobs_enabled = true` で `terraform apply`。ルールが 7 つ有効になる（`aws events list-rules --name-prefix legalbridge-`）
- [ ] 次の `flow-notice`（15 分ごと）・`backlog-pull`（5 分ごと）が AWS のログに出る

### 3.13 開ける

- [ ] 利用者へ告知（新しい URL。ブックマークを替える）
- [ ] 終わりの時刻を控える

---

## 4. 切替の後

### 当日〜1 週間

- [ ] 毎朝のジョブ（8:10 売上台帳・8:50 発注・9:00 納期・平日 9:00 daily）が動いた（ログと Slack への通知）
- [ ] アラーム（`LB-PROD-*`）が鳴っていない。メールの購読を承認してある
- [ ] Gmail の取込（30 分ごと）で新しい依頼が入る
- [ ] search-api を呼んでいるもの（GAS・admin-ui）の宛先を `https://<search_hostname>` に替えた
- [ ] ローカルは**読み取り専用のまま触らない**（切戻しの戻り先。`runbook-rollback.md` 2 章）

### 1〜2 週間後

- [ ] ローカルへ戻す見込みが無いと決めたら、ローカルを AWS の写しに切り替える：
  1. 予備系で書き込み中だったなら記録を閉じる：`docker compose run --rm ops backup-close discard`
     （「捨てる」と出るが、その分は AWS に写してある。GCP へ持ち帰るものは無い）
  2. ローカルの app は手元の DB（`standby`）を見たままにする（`docker compose run --rm ops target` で確かめる。
     `primary` は GCP の Cloud SQL を指すので使わない）
  3. `.env` を `SYNC_MODE=ssm`・`SSM_TARGET`・`RDS_HOST`・`RDS_PORT` にし、`docker compose run --rm ops-aws sync`
     （ローカルの v3 が AWS の中身で入れ替わる）

- [ ] Slack・CloudSign の宛先を AWS に直接向ける（3.11 の「口を経由できないとき」と同じ）。新しく配るリンクは
      `PUBLIC_BASE_URL` で既に AWS を指している
- [ ] 古いリンク（30 日有効）が切れるのを待って、GCP の口を消す（`docs/v3-gateway.md`「口を止める・戻す」）

### 1 か月後（GCP を閉じる）

- [ ] 切戻しの見込みが無いことを決める
- [ ] Cloud SQL の最後の取り出しを S3（`terraform output archive_bucket`）へ：`pg_dump -Fc` 全体（`public` も）
- [ ] Cloud Run（V3・search-api・口）を消し、Cloud SQL を止める（さらに後で消す）
- [ ] **GCP のプロジェクトは消さない**（Workload Identity プール・SA・Drive の共有・Cognito 用の OAuth クライアントがある）
- [ ] Cloud Scheduler のジョブを消す
