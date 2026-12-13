# AWS 版 手順書：切戻し（AWS → ローカル）

切替（`runbook-cutover.md`）の後に、本番を切替の前の形へ戻す手順。切替の元に戻す：
V3（`v3`・`lb_ops`）は **PC のローカル DB（予備系）** へ、search-api の旧表（`legacy_v2`）は **GCP の Cloud SQL** へ
（search-api は GCP に戻る）。どこまで進んでいたかで、手順の重さが違う。

| いつ | 戻し方 | 失うもの |
|---|---|---|
| **1 章**：切替の当日、3.10 で「開ける」と決める前 | ローカルと GCP を切替の前の状態に戻すだけ | なし（AWS には何も書いていない） |
| **2 章**：AWS で書き込みが始まった後 | AWS を止め、AWS の中身をローカルへ写し戻してから開ける | なし（写し戻すので）。止まる時間は切替と同じくらい |
| アプリの版だけ戻したい | 切戻しではない。`runbook-deploy.md` 5 章 | |

作業する場所（ops-aws）と口の張り方は `runbook-deploy.md` 0 章・`runbook-cutover.md` 2 章。
ローカルの操作は PC の PowerShell で `infra\local` から。

> **まだ一度も通していない手順**（2026-12-13 時点）。2 章のデータの写し戻し（RDS → PostgreSQL。`initial-load.sh` の逆向き）
> は手元の Docker で確かめた：先の古いスキーマを退けてから入れる・行数一致・ランタイムロールで読める・違う CA の証明書は断る。
> 予備系で書き込み中の DB を元にした写し（記録の引き金を入れない）も確かめた。

## 0. 戻すと決める前に

- 何が起きているか、AWS のまま直せないかを先に見る（設定の誤り・権限の不足は、たいてい AWS のまま直る）
- 戻すと決めたら、**決めた時刻**と理由を控える
- 切替の時の控えがあるか（Cloud Shell の `~/scheduler-before-cutover.txt`・`~/readonly-before-cutover.txt`・
  `~/gateway-upstream-before.txt`）。ローカルの DB が切替の時のまま（読み取り専用で触っていない）か。
  ローカルを AWS の写しに切り替えた後（`runbook-cutover.md` 4 章「1〜2 週間後」）は、この手順は使えない

---

## 1. AWS に書き込む前（切替の当日、3.10 で止めた）

ローカルの中身は切替を始めた時のまま。AWS を止めて、ローカルと GCP を切替の前の状態に戻す。

### 1.1 AWS を止める

- [ ] 3.11（口の行き先）を済ませていたら、口を元の行き先へ戻す（Cloud Shell）：

  ```bash
  R=asia-northeast1; P=legalbridge-488506
  gcloud run services update legalbridge-v3-gateway --region=$R --project=$P --update-env-vars=UPSTREAM=$(cat ~/gateway-upstream-before.txt)
  ```

- [ ] 3.12（定期実行）を済ませていたら止める：`runbook-deploy.md` 4.4 の `disable-rule`（あとで `jobs_enabled = false` で apply）
- [ ] `v3_desired_count = 0`・`search_api_desired_count = 0` で apply

### 1.2 ローカルを開ける

`.env` を `READ_ONLY=false` に戻して：

```powershell
docker compose up -d app
```

- [ ] ローカルの画面で書き込める（読み取り専用の表示が消える）

### 1.3 GCP を切替の前の状態に戻す（Cloud Shell）

```bash
gcloud run services update legalbridge-v3 --region=$R --project=$P --update-env-vars=READ_ONLY=$(cat ~/readonly-before-cutover.txt)
awk '$2=="ENABLED"{print $1}' ~/scheduler-before-cutover.txt | grep -E '^legalbridge-v3' \
  | xargs -r -n1 gcloud scheduler jobs resume --location=$R --project=$P
```

（`readonly-before-cutover.txt` が空なら、切替の前は `READ_ONLY` が無かった：`--remove-env-vars=READ_ONLY` にする）

- [ ] 切替で search-api のロールを読み取り専用にしていたら戻す（Cloud SQL で
      `ALTER ROLE "<search-api の DB ユーザー>" RESET default_transaction_read_only;` → search-api に新しいリビジョン）
- [ ] Cloud Build のトリガー `legalbridge-v3-deploy` を、切替の前に有効だったなら有効に戻す（コンソール）
- [ ] 利用者へ告知（今までの URL のまま使う）
- [ ] RDS に入れたスキーマは、次の切替の前に消える（`runbook-cutover.md` 3.5）。そのままでよい

---

## 2. AWS で書き込みが始まった後

AWS の RDS が一番新しい。**AWS を止め → RDS の V3 をローカルへ、旧表を Cloud SQL へ写し → 開ける。**
切替の時の中身は、どちらも消さずに名前を変えて残す（`v3_before_rollback_<日付>` など）。

### 2.1 前提を確かめる

- [ ] **コードの版**：AWS で最後に出した版で、DB の移行が増えていないか。増えていたら、ローカルの app も同じ版にしてから開ける
      （PC の `legalbridge_GCP_V2` を同じコミットまで進めて app を作り直す。2.7）。列を消した・名前を変えた移行があると、
      古い版の app は動かない
- [ ] **PostgreSQL のバージョン**：ローカル（17）と Cloud SQL が RDS と同じか新しいこと（`initial-load.sh` は先が古いと止まる）

### 2.2 告知と AWS の書き込みを止める（ops-aws）

- [ ] 告知（止まる時間）
- [ ] 定期実行を止める（`runbook-deploy.md` 4.4 の `disable-rule`）
- [ ] V3 を読み取り専用に（`runbook-deploy.md` 4.3）：

  ```bash
  TD=$(FAMILY=legalbridge-v3 CONTAINER=v3 /aws/render-task-def.sh READ_ONLY=true)
  SERVICE=legalbridge-v3 TASK_DEFINITION=$TD /aws/deploy-service.sh
  ```

- [ ] search-api：RDS に postgres_admin でつないで（`runbook-cutover.md` 2 章の 5434 番）
      `ALTER ROLE "<search-api の DB ユーザー>" SET default_transaction_read_only = on;` →
      `aws ecs update-service --cluster $CLUSTER --service legalbridge-search-api --force-new-deployment`
- [ ] GitHub の `AWS_DEPLOY_ENABLED` を `false`（作業中に main へ入っても動かないように）
- [ ] RDS で書いている接続が無い：`SELECT usename, state, left(query, 60) FROM pg_stat_activity WHERE datname = 'legalbridge' AND state <> 'idle';`

### 2.3 RDS のスナップショット

```bash
aws rds create-db-snapshot --db-instance-identifier legalbridge --db-snapshot-identifier legalbridge-before-rollback-$(date +%Y%m%d-%H%M)
```

### 2.4 ローカルの古い中身を退ける（PowerShell）

ローカルの app が読み取り専用のまま（切替の 3.3 から）であることを確かめてから。

1. 予備系で書き込み中だったなら、その記録を閉じる（その分は AWS に写してあり、これから AWS の中身ごと戻ってくる）：

   ```powershell
   docker compose run --rm ops backup-status
   docker compose run --rm ops backup-close discard      # 「書き込みは始まっていません」と出れば不要
   ```

2. スキーマの名前を変える（`YYYYMMDD` は今日に置き換える）：

   ```powershell
   @'
   ALTER SCHEMA v3        RENAME TO v3_before_rollback_YYYYMMDD;
   ALTER SCHEMA lb_ops    RENAME TO lb_ops_before_rollback_YYYYMMDD;
   '@ | docker compose run --rm -T --entrypoint psql ops -v ON_ERROR_STOP=1
   ```

（ローカルの `legacy_v2` は古いまま使わないので、そのままでよい）

**Cloud SQL の旧表も退ける**（ops-aws の 5433 番、postgres で。GCP の search-api はロールが読み取り専用のまま＝切替の 3.3）：

```sql
SELECT current_setting('cloudsql.iam_authentication', true) IS NOT NULL AS cloudsql, current_user;  -- t なら Cloud SQL
ALTER SCHEMA legacy_v2 RENAME TO legacy_v2_before_rollback_YYYYMMDD;
```

退けた中身は 2 週間ほど残し、落ち着いてから `DROP SCHEMA … CASCADE`。

### 2.5 写し戻す（ops-aws）

`initial-load.sh` を逆向きに使う（元 = RDS、先 = ローカル）。ランタイムロールはローカルにもうあるので作らない。

**V3：RDS → ローカル**

```bash
SRC_HOST=127.0.0.1 SRC_PORT=5434 SRC_USER=postgres_admin SRC_PASSWORD="$RDS_PW" SRC_SSLMODE=verify-ca \
DST_HOST=db DST_PORT=5432 DST_USER=postgres DST_PASSWORD="$PGPASSWORD" DST_SSLMODE=disable \
SCHEMAS="v3 lb_ops" OUT=/dumps/rollback-$(date +%Y%m%d) /aws/initial-load.sh
```

**旧表：RDS → Cloud SQL**

```bash
SRC_HOST=127.0.0.1 SRC_PORT=5434 SRC_USER=postgres_admin SRC_PASSWORD="$RDS_PW" SRC_SSLMODE=verify-ca \
DST_HOST=127.0.0.1 DST_PORT=5433 DST_USER=postgres DST_PASSWORD="$CSQL_PW" DST_SSLMODE=disable \
SCHEMAS=legacy_v2 OUT=/dumps/rollback-legacy-$(date +%Y%m%d) /aws/initial-load.sh
```

（Cloud SQL の PostgreSQL が RDS より古いと「先が元より古い」で止まる。そのときは相談する）

- [ ] どちらも「一致しました」。合わなければ AWS の書き込みが残っていた。2.2 を見直し、先の新しいスキーマを消して
      （退けた方ではない。名前をよく見る）やり直す

### 2.6 ローカルのロールの権限

- [ ] ランタイムロールは 2.5 が済ませている
- [ ] Cloud SQL：GCP の search-api のロールに `legacy_v2` の権限（`runbook-cutover.md` 3.7 と同じ GRANT。写し戻しは権限を持ち込まない）

### 2.7 ローカルを開ける

- [ ] 2.1 で版を合わせるなら、PC のリポジトリを AWS と同じコミットにして app を作り直す（`docker compose build app`）
- [ ] `.env` を `READ_ONLY=false` にして `docker compose up -d app`
- [ ] 口・Slack・CloudSign の宛先を切替の前に戻す（1.1 の `UPSTREAM`。直接 AWS に替えていたものは元の URL へ）
- [ ] GCP を切替の前の状態に戻す（1.3。search-api のロールの読み取り専用を外し、新しいリビジョンを作る）
- [ ] search-api を呼んでいるもの（GAS・admin-ui）の宛先を戻した
- [ ] 確かめる：ログイン・主な一覧の件数が AWS と同じ・PDF を 1 枚・影響の小さい書き込みを 1 回
- [ ] 告知

### 2.8 AWS を止めておく

- [ ] `v3_desired_count = 0`・`search_api_desired_count = 0`・`jobs_enabled = false` で apply
- [ ] AWS の V3 の最新の版は `READ_ONLY=true` のまま残る（デプロイは最新の版をもとにするので、次のデプロイでも
      読み取り専用が続く）。次に切り替えるときは、切替の 3.9 で `READ_ONLY=false` を入れる（`runbook-cutover.md` 3.9）
- [ ] search-api のロールの `default_transaction_read_only` は RDS に残っている。次の切替で
      `ALTER ROLE … RESET default_transaction_read_only` を忘れない
- [ ] 戻した理由と、次に切り替えるまでに直すことを控える

---

## 3. 切戻しの後で気をつけること

- 切替から切戻しまでの間に AWS から送ったもの（Gmail・Slack・CloudSign・Drive への保存）は、外ではもう起きている。
  DB には AWS で書いた記録があり、写し戻したのでローカルでもそのまま見える
- 2.4 で予備系の記録を閉じたので、**この後ローカルから GCP の Cloud SQL へ「持ち帰る」（`ops failback`）ことはできない**
  （記録が切れている）。GCP を本番に戻すなら、Cloud SQL へ丸ごと写す（`initial-load.sh` で元 = ローカル、先 = Cloud SQL。
  Cloud SQL の古いスキーマは同じように名前を変えて退ける）
- ローカルで書き始めるとき、記録を残したいなら `ops backup-begin` をやり直す（id が 10 億番台より先へ進む）
- 次に切り替えるときは、`runbook-cutover.md` を最初から（練習も含めて）やり直す。RDS の古いスキーマは 3.5 で消える
