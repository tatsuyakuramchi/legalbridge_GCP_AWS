# AWS 版 手順書：切戻し（AWS → GCP）

切替（`runbook-cutover.md`）の後に、本番を GCP へ戻す手順。どこまで進んでいたかで、手順の重さが違う。

| いつ | 戻し方 | 失うもの |
|---|---|---|
| **1 章**：切替の当日、3.10 で「開ける」と決める前 | GCP の読み取り専用を解くだけ | なし（AWS には何も書いていない） |
| **2 章**：AWS で書き込みが始まった後 | AWS を止め、AWS の中身を GCP へ写し戻してから開ける | なし（写し戻すので）。止まる時間は切替と同じくらい |
| アプリの版だけ戻したい | 切戻しではない。`runbook-deploy.md` 5 章 | |

作業する場所（ops-aws）と口の張り方は `runbook-deploy.md` 0 章・`runbook-cutover.md` 2 章。

> **まだ一度も通していない手順**（2026-12-13 時点）。2 章のデータの写し戻し（RDS → Cloud SQL。`initial-load.sh` の逆向き）
> だけは手元の Docker で確かめた：Cloud SQL の古いスキーマを退けてから入れる・行数一致・ランタイムロールで読める・
> 違う CA の証明書は断る。

## 0. 戻すと決める前に

- 何が起きているか、AWS のまま直せないかを先に見る（設定の誤り・権限の不足は、たいてい AWS のまま直る）
- 戻すと決めたら、**決めた時刻**と理由を控える
- GCP 側は切替の時のまま残っているか：Cloud Run（V3・search-api・口）、Cloud SQL、止めた定期実行の控え
  （`~/scheduler-before-cutover.txt`）。1 か月後の片付け（`runbook-cutover.md` 4 章）を済ませた後なら、この手順は使えない

---

## 1. AWS に書き込む前（切替の当日、3.10 で止めた）

GCP の中身は切替を始めた時のまま。AWS を止めて GCP を開け直す。

### 1.1 AWS を止める

- [ ] 3.11（口の行き先）を済ませていたら、口を GCP の V3 へ戻す（Cloud Shell）：

  ```bash
  R=asia-northeast1; P=legalbridge-488506
  V3_URL=$(gcloud run services describe legalbridge-v3 --region=$R --project=$P --format='value(status.url)')
  gcloud run services update legalbridge-v3-gateway --region=$R --project=$P --update-env-vars=UPSTREAM=$V3_URL
  ```

- [ ] 3.12（定期実行）を済ませていたら止める：`runbook-deploy.md` 4.4 の `disable-rule`（あとで `jobs_enabled = false` で apply）
- [ ] `v3_desired_count = 0`・`search_api_desired_count = 0` で apply

### 1.2 GCP を開ける（Cloud Shell）

```bash
gcloud run services update legalbridge-v3 --region=$R --project=$P --update-env-vars=READ_ONLY=false
```

search-api（Cloud SQL に postgres でつないで）：

```sql
ALTER ROLE "<search-api の DB ユーザー>" RESET default_transaction_read_only;
```

その後 search-api に新しいリビジョンを作る（`gcloud run services update <search-api> --region=$R --update-env-vars=CUTOVER=$(date +%s)`）。

定期実行を、止める前に動いていたものだけ戻す：

```bash
awk '$2=="ENABLED"{print $1}' ~/scheduler-before-cutover.txt | grep -E '^legalbridge-v3' \
  | xargs -r -n1 gcloud scheduler jobs resume --location=$R --project=$P
```

- [ ] Cloud Build のトリガー `legalbridge-v3-deploy` を有効に戻す（コンソール）
- [ ] V3 の画面で書き込める（読み取り専用の表示が消える）
- [ ] 利用者へ告知（今までの URL のまま使う）
- [ ] RDS に入れたスキーマは、次の切替の前に消える（`runbook-cutover.md` 3.5）。そのままでよい

---

## 2. AWS で書き込みが始まった後

AWS の RDS が一番新しい。**AWS を止め → RDS の中身を Cloud SQL へ写し → GCP を開ける。**
Cloud SQL の切替の時の中身は、消さずに名前を変えて残す（`v3_before_rollback_<日付>`）。

### 2.1 前提を確かめる

- [ ] **コードの版**：AWS で最後に出した版で、DB の移行が増えていないか。増えていたら、GCP にも同じ版以上を出せる状態か
      （GCP 版の `main` に入っているか）。GCP の古い版のアプリは、新しい列・表のある DB でも動くことが多いが、
      列を消した・名前を変えた移行があれば動かない。迷ったら GCP の版を AWS と同じにしてから開ける（2.7）
- [ ] **PostgreSQL のバージョン**：Cloud SQL が RDS と同じか新しいこと（`initial-load.sh` は先が古いと止まる）
- [ ] search-api の表は `legacy_v2` にある（既定で写し戻す）。Cloud SQL の本番がまだ `public` のままだと、写し戻した
      `legacy_v2` と古い `public` の両方ができる。その場合は 2.4 の前に Cloud SQL で 203 を流して `public` を空にしておく

### 2.2 告知と AWS の書き込みを止める（ops-aws）

- [ ] 告知（止まる時間）
- [ ] 定期実行を止める（`runbook-deploy.md` 4.4 の `disable-rule`）
- [ ] V3 を読み取り専用に（`runbook-deploy.md` 4.3）：

  ```bash
  TD=$(FAMILY=legalbridge-v3 CONTAINER=v3 /aws/render-task-def.sh READ_ONLY=true)
  SERVICE=legalbridge-v3 TASK_DEFINITION=$TD /aws/deploy-service.sh
  ```

- [ ] search-api：RDS に postgres_admin でつないで（`runbook-cutover.md` 2 章の 5434 番）
      `ALTER ROLE "<search-api の DB ユーザー>" SET default_transaction_read_only = on;` → `aws ecs update-service --cluster $CLUSTER --service legalbridge-search-api --force-new-deployment`
- [ ] GitHub の `AWS_DEPLOY_ENABLED` を `false`（作業中に main へ入っても動かないように）
- [ ] 書いている接続が無い：`SELECT usename, state, left(query, 60) FROM pg_stat_activity WHERE datname = 'legalbridge' AND state <> 'idle';`

### 2.3 RDS のスナップショット

```bash
aws rds create-db-snapshot --db-instance-identifier legalbridge --db-snapshot-identifier legalbridge-before-rollback-$(date +%Y%m%d-%H%M)
```

### 2.4 Cloud SQL の古い中身を退ける

GCP の書き込みは切替から止まったまま（READ_ONLY・定期実行が止まっている）ことを確かめてから。Cloud SQL に postgres でつないで（5433 番）：

```sql
SELECT current_setting('cloudsql.iam_authentication', true) IS NOT NULL AS cloudsql, current_user;  -- t なら Cloud SQL
ALTER SCHEMA v3     RENAME TO v3_before_rollback_YYYYMMDD;
ALTER SCHEMA lb_ops RENAME TO lb_ops_before_rollback_YYYYMMDD;
ALTER SCHEMA legacy_v2 RENAME TO legacy_v2_before_rollback_YYYYMMDD;   -- 無ければ飛ばす
```

（日付は今日に置き換える。退けた中身は 2 週間ほど残し、落ち着いてから `DROP SCHEMA … CASCADE`）

### 2.5 写し戻す（ops-aws）

`initial-load.sh` を逆向きに使う（元 = RDS、先 = Cloud SQL）。ランタイムロールは Cloud SQL にもうあるので作らない。

```bash
SRC_HOST=127.0.0.1 SRC_PORT=5434 SRC_USER=postgres_admin SRC_PASSWORD="$RDS_PW" SRC_SSLMODE=verify-ca \
DST_HOST=127.0.0.1 DST_PORT=5433 DST_USER=postgres DST_PASSWORD="$CSQL_PW" DST_SSLMODE=disable \
OUT=/dumps/rollback-$(date +%Y%m%d) /aws/initial-load.sh
```

- [ ] 「一致しました」。合わなければ AWS の書き込みが残っていた。2.2 を見直し、Cloud SQL の `v3`・`lb_ops` を消して
      （退けた方ではない。名前をよく見る）やり直す

### 2.6 Cloud SQL のロールの権限

- [ ] 予備系の同期ロール：`infra/local/sql/backup_role.sql` の `GRANT`・`ALTER DEFAULT PRIVILEGES` の行
- [ ] search-api のロール：`legacy_v2` の権限（`runbook-cutover.md` 3.7 と同じ GRANT）。v3 の権限も付けていたなら、それも
- [ ] GCP の search-api に `PGOPTIONS=-c search_path=legacy_v2,public` が入っている（旧表が `legacy_v2` にあるため。
      `gcloud run services update <search-api> --region=$R --update-env-vars="PGOPTIONS=-c search_path=legacy_v2,public"`）

### 2.7 GCP を開ける（Cloud Shell）

- [ ] 2.1 で版を合わせるなら：Cloud Build のトリガーを有効に戻し、`gcloud builds triggers run legalbridge-v3-deploy --branch=main`
      （DB 移行も流れる。トリガーの `_READ_ONLY` が false なら、これで読み取り専用も外れる）
- [ ] 版を合わせないなら：1.2 と同じ（`READ_ONLY=false`・search-api のロール・定期実行・トリガー）
- [ ] 口を GCP の V3 へ戻す（1.1 の `UPSTREAM`）。Slack・CloudSign の宛先を AWS に直接替えていたら、口の URL へ戻す
      （`docs/v3-gateway.md`・`docs/v3-mail-cloudsign.md`）
- [ ] search-api を呼んでいるもの（GAS・admin-ui）の宛先を戻した
- [ ] 確かめる：ログイン・主な一覧の件数が AWS と同じ・PDF を 1 枚・影響の小さい書き込みを 1 回・次の定期実行がログに出る

### 2.8 AWS を止めておく

- [ ] `v3_desired_count = 0`・`search_api_desired_count = 0`・`jobs_enabled = false` で apply
- [ ] AWS の V3 の最新の版は `READ_ONLY=true` のまま残る（デプロイは最新の版をもとにするので、次のデプロイでも
      読み取り専用が続く）。次に切り替えるときは、切替の 3.9 で `READ_ONLY=false` を入れる（`runbook-cutover.md` 3.9）
- [ ] search-api のロールの `default_transaction_read_only` は RDS に残っている。次の切替で RDS のスキーマを入れ直しても
      ロールの設定は残るので、`ALTER ROLE … RESET default_transaction_read_only` を忘れない
- [ ] 予備系の `.env` を `SYNC_MODE` の GCP の値（`proxy` か `export`）に戻す
- [ ] 告知。戻した理由と、次に切り替えるまでに直すことを控える

---

## 3. 切戻しの後で気をつけること

- 切替から切戻しまでの間に AWS から送ったもの（Gmail・Slack・CloudSign・Drive への保存）は、外ではもう起きている。
  DB には AWS で書いた記録があり、写し戻したので GCP でもそのまま見える
- 写し戻しで GCP に入った中身は、AWS で最後に動いていた版の形。GCP の版が古いと、画面に出ない項目があることがある（2.1）
- 次に切り替えるときは、`runbook-cutover.md` を最初から（練習も含めて）やり直す。RDS の古いスキーマは 3.5 で消える
