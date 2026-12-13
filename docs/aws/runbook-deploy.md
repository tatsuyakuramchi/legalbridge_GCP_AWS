# AWS 版 手順書：デプロイ

AWS（ECS）で動いている V3 と search-api を、新しい版に入れ替える・設定を変える・前の版へ戻すときの手順。
GCP 版の `docs/v3-deploy-migrate.md`・`infra/v3/cloudbuild.yaml` に当たる。

関連：DB 移行 → `runbook-migrate.md`、GCP からの切替 → `runbook-cutover.md`、切戻し → `runbook-rollback.md`、
初めの設定 → `terraform.md` 6 章。

> **まだ本物の AWS では一度も流していない手順**（2026-12-13 時点）。初めて流したら、違ったところを直す。

---

## 0. 作業する場所（どの手順でも同じ）

AWS の操作は、PC の **ops-aws コンテナ**の中でする（AWS CLI・Session Manager・psql・jq・RDS の CA 束が入っている。
`infra/aws` が `/aws`、`infra/v3` が `/v3` に見える）。

```bash
cd infra/local
docker compose run --rm ops-aws aws-login              # 初回と、ログインが切れたとき
docker compose run --rm --entrypoint bash ops-aws      # 中に入る
```

中で最初に：

```bash
aws sts get-caller-identity          # 自分のアカウント・ロールが出ること
export CLUSTER=legalbridge           # terraform output -raw ecs_cluster
```

Terraform は別（PC の Terraform で `infra/aws/terraform/envs/prod` にて。`terraform.md`）。

### 名前の一覧

| もの | 名前 |
|---|---|
| クラスタ | `legalbridge` |
| サービス | `legalbridge-v3`・`legalbridge-search-api`（構成 A は `legalbridge-cloudflared` も。デプロイでは触らない） |
| タスク定義（family）とコンテナ | `legalbridge-v3`／`v3`、`legalbridge-search-api`／`search-api`、`legalbridge-migrate`／`migrate` |
| ログ | `/ecs/legalbridge/v3`・`/ecs/legalbridge/search-api`・`/ecs/legalbridge/migrate` |
| ECR | `legalbridge-v3`・`legalbridge-search-api`・`legalbridge-migrate`（タグはコミットの SHA。書き換え不可） |
| 定期実行（EventBridge のルール） | `legalbridge-daily`・`-delivery-alert`・`-order-alert`・`-sale-ledger-sync`・`-mail-intake`・`-backlog-pull`・`-flow-notice` |

---

## 1. 普段のデプロイ（何もしなくてよい）

`main` に入れると次のように進む。人がするのは結果を見ることだけ。

1. `ci`（V3 の型・試験・ビルド、search-api、シェル、Terraform）が走る
2. 通ると `deploy-aws` が走る：イメージ → ECR → **DB 移行** → V3 → search-api → `/health`
3. GitHub の Actions の画面で `deploy-aws` が緑になれば終わり。まとめ（Summary）に入れた版が出る

DB 移行で止まれば、アプリは前の版のまま動き続ける（`runbook-migrate.md` 4 章）。
新しい版が立ち上がらなければ、ECS が前の版に戻し、ジョブは赤になる（下の 6 章）。

### 見るところ

```bash
aws ecs describe-services --cluster $CLUSTER --services legalbridge-v3 legalbridge-search-api \
  --query 'services[].[serviceName, deployments[0].rolloutState, runningCount, desiredCount, taskDefinition]' --output table
aws logs tail /ecs/legalbridge/v3 --since 30m --follow      # アプリのログ（Ctrl+C で抜ける）
```

---

## 2. 手で流す

同じ版を流し直したいとき・設定だけを反映したいとき：GitHub → Actions → **deploy-aws** → **Run workflow**（枝は `main`）。

- 同じ SHA のイメージがもうあれば作り直さない（数分で終わる）
- `skip_migrate` は普段は外したまま（`runbook-migrate.md` 3 章）
- 環境 `production` に承認者を付けていれば、承認を待つ

## 3. デプロイを止める

リポジトリの Variables で `AWS_DEPLOY_ENABLED` を `true` 以外にする（`false` など）。
`main` に入れても `deploy-aws` は飛ばされる（ci は走る）。戻すときは `true` に。
走っている途中のものは止めない（DB 移行が半端になる）。終わるのを待つ。

---

## 4. 設定を変える

### 4.1 環境変数（`ADMIN_EMAILS`・`SLACK_MODE` など）

1. `envs/prod` の tfvars の `v3_environment`（search-api は `search_api_environment`）を直す
2. `terraform plan` で、タスク定義だけが変わることを確かめて `terraform apply`
3. **2 章の手で流す**（サービスは Terraform が作った版を見ない。デプロイが最新の版をもとに作り直したときに入る）

### 4.2 シークレットの値（パスワード・トークン）

値は Secrets Manager にだけある（コード・tfvars・GitHub には書かない）。

```bash
aws secretsmanager put-secret-value --secret-id legalbridge-v3-webhook-token --secret-string "$(openssl rand -hex 32)"
# タスクは起動したときにしか読まないので、入れ直す（版は変わらない）
aws ecs update-service --cluster $CLUSTER --service legalbridge-v3 --force-new-deployment >/dev/null
```

- `legalbridge-v3-webhook-token` を替えたら、**定期実行**（EventBridge の接続。Terraform が同じシークレットから作る）を
  `terraform apply` で入れ直し、**CloudSign の webhook の URL**（`?key=`）と search-api の `V3_WEBHOOK_TOKEN` も替える
- 新しいシークレットを足すときは、`v3_secret_names` に「環境変数名 = シークレット名」を足して apply →
  値を入れる → 2 章の手で流す。**値の入っていないシークレット**を指すと、タスクが
  `ResourceInitializationError: unable to pull secrets` で起動しない

### 4.3 書き込みを止める・戻す（READ_ONLY）

障害の調査・切替・切戻しのとき。イメージは替えずに環境変数だけ足す。

```bash
TD=$(FAMILY=legalbridge-v3 CONTAINER=v3 /aws/render-task-def.sh READ_ONLY=true)
SERVICE=legalbridge-v3 TASK_DEFINITION=$TD /aws/deploy-service.sh
```

戻すときは `READ_ONLY=false` で同じことをする。**消すのではなく `false` を入れる**
（デプロイは最新の版をもとにするので、`true` のままだと次のデプロイでも読み取り専用が続く）。

`READ_ONLY=true` の間、V3 は DB を読み取り専用のトランザクションで開き、外部連携（Slack・Gmail・CloudSign・Backlog）も送らない。

**`terraform apply` でタスク定義が変わったあとは、先に 2 章の手で流す。** apply はイメージのタグが `bootstrap` の版を
最新にするので、イメージを渡さない `render-task-def.sh` は「最新の版のイメージが …:bootstrap です」で止まる。

### 4.4 定期実行を一時的に止める

```bash
for j in daily delivery-alert order-alert sale-ledger-sync mail-intake backlog-pull flow-notice; do
  aws events disable-rule --name legalbridge-$j
done
# 戻す：enable-rule
```

ずっと止めるなら Terraform の `jobs_enabled = false`。`disable-rule` で止めたものは、次の `terraform apply` で動き出す。

---

## 5. 前の版へ戻す（アプリだけ）

新しい版が動いたが不具合があるとき。**DB 移行は戻らない**ので、戻す版が今の DB の形で動くかを先に考える
（列を足しただけなら古い版でも動く。列を消した・名前を変えた版は戻せない）。

本筋は **revert のコミットを `main` に入れる**（ci → デプロイが走る）。急ぐときは前のタスク定義に切り替える：

```bash
aws ecs list-task-definitions --family-prefix legalbridge-v3 --sort DESC --max-items 5 --query 'taskDefinitionArns' --output text
SERVICE=legalbridge-v3 TASK_DEFINITION=<戻したい版の ARN> /aws/deploy-service.sh
```

search-api も同じ（`legalbridge-search-api`）。そのあと必ず revert を `main` に入れる（入れないと、次のデプロイで
不具合のある版の環境変数・イメージから作り直される）。

---

## 6. 失敗したとき

GitHub の `deploy-aws` のどの段で赤になったかで見る。

| 段・ログ | 意味と対処 |
|---|---|
| ジョブが飛ばされる（skipped） | `AWS_DEPLOY_ENABLED` が `true` でない、または ci が赤・PR の ci だった |
| `configure-aws-credentials`：Not authorized to perform sts:AssumeRoleWithWebIdentity | ジョブが環境 `production` で動いていない／`main` 以外の枝から流した／`AWS_DEPLOY_ROLE_ARN` が違う |
| ECR へ push：AccessDenied・name unknown | ロールの権限か、リポジトリ名の違い（`terraform apply` が済んでいるか） |
| イメージを作る段で落ちる | `Dockerfile.v3`・`services/search-api/Dockerfile` の問題。手元で `docker build` して確かめる |
| DB 移行 | `runbook-migrate.md` 4 章 |
| 「前の版に戻りました」・FAILED | 新しい版が立ち上がらなかった。下の「サービスのイベント」と、新しいタスクのログを見る |
| 「30 分で落ち着きませんでした」 | 立ち上がりが遅いか、ヘルスチェックが通らない。サービスは切り替え途中のまま。イベントを見て、直らなければ 5 章 |
| `/health` を叩く段だけ赤 | アプリは入れ替わっている。入口（ALB・Cloudflare）・DNS を見る。`APP_URL` が正しいか |

サービスのイベントと、止まったタスクの理由：

```bash
aws ecs describe-services --cluster $CLUSTER --services legalbridge-v3 \
  --query 'services[0].events[:10].[createdAt, message]' --output text
aws ecs list-tasks --cluster $CLUSTER --service-name legalbridge-v3 --desired-status STOPPED --query 'taskArns[:3]' --output text \
  | xargs -r aws ecs describe-tasks --cluster $CLUSTER --query 'tasks[].[stoppedReason, containers[0].reason, containers[0].exitCode]' --output text --tasks
```

| 理由 | 対処 |
|---|---|
| `ResourceInitializationError: unable to pull secrets` | シークレットに値が無い・名前が違う（4.2） |
| `CannotPullContainerError` | NAT が無い・ECR のタグが無い |
| 終了コード 1、ログに「起動を止めました：…」 | 起動時の点検（`aws-startup.ts`）。足りない・形の違う環境変数がその後ろに出る（`ALB_ARN`・`GOOGLE_WIF_*` など） |
| ヘルスチェックの失敗（`Task failed ELB health checks`） | アプリが 8080 番で待ち受ける前に落ちている・遅い。ログを見る。`/health` は DB につながらなくても 200 を返し、中の `database` に結果が出る（DB の確かめは `curl <URL>/health`） |
