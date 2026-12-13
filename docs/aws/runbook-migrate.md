# AWS 版 手順書：DB 移行

RDS の中身（`v3`・`lb_ops`）を今のコードにそろえる手順。GCP 版の `docs/v3-deploy-migrate.md` の AWS 版。
**流す SQL と順番は GCP 版と同じ**（`infra/v3/deploy-migrate.sh`）。違うのは、どこで・誰が流すかだけ。

作業する場所（ops-aws コンテナ）と名前の一覧は `runbook-deploy.md` 0 章。

> **まだ本物の AWS では一度も流していない手順**（2026-12-13 時点）。手元の Docker では確かめた（`README.md` 4.5 章）。

---

## 1. しくみ

| | GCP | AWS |
|---|---|---|
| いつ | `main` へのマージで、アプリを出す前（Cloud Build の migrate の段） | 同じ（GitHub Actions の `deploy-aws` の「DB 移行」の段） |
| どこで | Cloud Build の中で Cloud SQL Auth Proxy 越し | ECS の単発タスク `legalbridge-migrate`（RDS と同じ VPC の中） |
| つなぐ人 | `postgres`（パスワードは Secret Manager） | RDS のマスターユーザー `postgres_admin`（パスワードは RDS が管理する Secrets Manager。自動で入れ替わっても読み直す） |
| SSL | なし（Proxy が暗号化） | `verify-full`（RDS の CA 束で名前まで確かめる） |
| 止めるとき | トリガーの `_MIGRATE=off` | 3 章 |
| ログ | Cloud Build のログ | Actions のログにそのまま出る（`/ecs/legalbridge/migrate` にも残る） |

流れるもの：

1. `catchup_schema.sql`（毎回）：004_amend → 番号付きの作りの変更 → 004_amend → 002_views → 003_grants。何度流しても同じ
2. `deploy-migrations.txt` に書いた SQL（1 回だけ）。流したものは `lb_ops.deploy_migrations` に控える

`lock_timeout=30s`・`statement_timeout=15min`。どこかで止まるとアプリは出ない（前の版のまま）。それより前に当てた分は残るが、
どれも流し直してよい。

**移行タスクのイメージは、そのデプロイのコミットから作る**（`infra/aws/migrate/Dockerfile`。`infra/v3` を丸ごと入れる）。
コードと SQL の版がずれることはない。

## 2. SQL を足すとき

GCP 版と同じ（`docs/v3-deploy-migrate.md`「これから SQL を足すとき」）。GCP 版の `main` を取り込めば
（`README.md` 6 章）、次の AWS のデプロイで RDS にも流れる。AWS 側で手で流すことは無い。

---

## 3. 手で流す・止める

### 3.1 デプロイを待たずに流す

GitHub → Actions → deploy-aws → Run workflow（アプリも入れ替わる。同じ版なら中身は変わらない）。

移行だけを流したいとき（ops-aws の中で。値は `terraform output -json migrate_task`）：

```bash
export CLUSTER=legalbridge TASK_DEFINITION=legalbridge-migrate
export SUBNETS=subnet-aaa,subnet-bbb SECURITY_GROUPS=sg-ccc
/aws/run-migrate-task.sh
```

最新の版の移行タスク（最後のデプロイのイメージ）で流れる。終わりに「== 完了」「移行が終わりました」が出れば OK。
2 回目以降は「今回 0 本」になる。

### 3.2 止める

- 1 回だけ飛ばす：Run workflow で `skip_migrate` に印を付ける。**移行タスクそのものが壊れていて直すときだけ**
  （アプリだけ先に出すと、新しい列を読むコードが古い DB で落ちる）
- ずっと止める：移行タスクの版に `MIGRATE=off` を入れる。デプロイは最新の版をもとに作るので、次からも off のまま

  ```bash
  FAMILY=legalbridge-migrate CONTAINER=migrate /aws/render-task-def.sh MIGRATE=off
  # 戻す：MIGRATE=on で同じことをする
  ```

  off の間、移行の段は「DB の移行は止めています」と出して通る（アプリは出る）

---

## 4. 止まったとき

Actions のログ（または `aws logs tail /ecs/legalbridge/migrate --since 1h`）の最後を見る。**アプリは出ていない**ので、急がなくてよい。

| ログ | 意味と対処 |
|---|---|
| タスクを起動できませんでした（`failures` が出る） | `MIGRATE_SUBNETS`・`MIGRATE_SECURITY_GROUPS`（リポジトリの Variables）が違う／ロールの PassRole が無い |
| `CannotPullContainerError` | NAT が無い・移行イメージが ECR に無い |
| `ResourceInitializationError: unable to pull secrets` | RDS が管理するシークレットを読めない（実行ロールの権限・ARN） |
| RDS（…）につながりません | セキュリティグループ（RDS の 5432 番へ、移行タスクの SG から入れるか） |
| `certificate verify failed`・`server certificate … does not match host name` | `PGHOST` が RDS のエンドポイントでない（別名・IP にしている） |
| password authentication failed | マスターのシークレットと RDS がずれている。RDS のコンソールで状態を見る |
| canceling statement due to lock timeout | アプリが表をつかんでいた。少し待って Run workflow |
| `40 分で終わりませんでした` | タスクは動いたまま。様子を見る（下）か止める：`aws ecs stop-task --cluster $CLUSTER --task <ARN>` |
| それ以外の SQL のエラー | 出たファイルと行を控えて相談。直したコミットを `main` に入れれば、次のデプロイで流れる |

動いている移行タスクを見る：

```bash
aws ecs list-tasks --cluster $CLUSTER --started-by deploy-migrate --query 'taskArns' --output text
```

---

## 5. 手で RDS を触る

### 5.1 読むだけ（調査）

予備系と同じ `ops sql-prod`（`.env` に `SYNC_MODE=ssm`・`SSM_TARGET`・`RDS_HOST`。同期用のロールで、読み取り専用でつながる）。
SQL はファイルで渡す（`infra/v3/diag/` などにあるもの）：

```bash
docker compose run --rm ops-aws sql-prod /v3/diag/orphan-documents.sql
```

### 5.2 書く（どうしても要るとき）

普段は使わない。書く SQL は 2 章の形にしてデプロイで流すのが本筋。急ぐときだけ、ops-aws の中で：

```bash
# SSM でポート転送を張る（Ctrl+C で切れる。別の端末から使う）
aws ssm start-session --target "$SSM_TARGET" --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters "host=$RDS_HOST,portNumber=5432,localPortNumber=5434" &
SECRET_ARN=<terraform output -raw rds_master_user_secret_arn>
export PGPASSWORD=$(aws secretsmanager get-secret-value --secret-id "$SECRET_ARN" --query SecretString --output text | jq -r .password)
export PGSSLMODE=verify-ca PGSSLROOTCERT=/etc/ssl/certs/rds-global-bundle.pem   # 127.0.0.1 越しは名前が合わないので CA だけ
psql -h 127.0.0.1 -p 5434 -U postgres_admin -d legalbridge
```

書く前に 6.1 のスナップショットを取る。終わったら `unset PGPASSWORD`、転送を止める（`kill %1`）。

---

## 6. 戻せるようにしておく

### 6.1 大きな変更の前のスナップショット

重い作りの変更・データの直しを含む版を出す前に（数分。動いたまま取れる）：

```bash
DB=legalbridge                                   # RDS のインスタンス名（Terraform の name）
SNAP="$DB-before-$(date +%Y%m%d-%H%M)"
aws rds create-db-snapshot --db-instance-identifier "$DB" --db-snapshot-identifier "$SNAP"
aws rds wait db-snapshot-available --db-snapshot-identifier "$SNAP"
```

自動のバックアップ（毎日 18:00 UTC = 3:00 JST、14 日分）と、その間の任意の時点への戻し（PITR）も別にある。

### 6.2 移行で中身を壊したとき

RDS は「その場で戻す」ことはできない。**別のインスタンスとして**、壊す前の時点に戻して作り、そこから要るものを持ってくる。

1. 書き込みを止める（`runbook-deploy.md` 4.3 の `READ_ONLY=true`、4.4 の定期実行）
2. RDS のコンソール → 対象 → 「アクション」→「特定時点への復元」（またはスナップショットから復元）。
   名前は `legalbridge-restore-<日付>`、**同じ VPC・サブネットグループ・セキュリティグループ**にする
3. 小さく直せるなら：戻したインスタンスから壊れた表だけを `pg_dump -t` で取り、本番へ入れる
4. 丸ごと戻すなら：本番のインスタンスの名前を変え、戻したものに元の名前を付ける（エンドポイントが同じになるので、
   アプリの設定は変えなくてよい）。Terraform の state とずれるので、終わったら `terraform plan` で差を見て合わせる
5. `READ_ONLY=false`、定期実行を戻す

どれを選ぶかは、壊れた範囲と、その後の書き込みの量による。迷ったら 1 で止めたまま相談する。
