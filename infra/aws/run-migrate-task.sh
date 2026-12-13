#!/usr/bin/env bash
# =====================================================================
# DB 移行の単発タスクを ECS で走らせ、終わるまで待つ（GitHub Actions のデプロイの段から呼ぶ）。
# 失敗（終了コードが 0 以外・起動できない・時間切れ）なら 0 以外で終わる。デプロイはそこで止める。
#
#   CLUSTER           ECS のクラスタ名
#   TASK_DEFINITION   移行タスクの定義（family か family:rev か ARN）
#   SUBNETS           カンマ区切り（RDS に届くプライベートサブネット）
#   SECURITY_GROUPS   カンマ区切り（RDS の 5432 番へ出られるもの）
#   CONTAINER         コンテナ名（既定 migrate）
#   MAX_WAIT_MIN      待つ上限（既定 40 分。catchup の 1 文の上限は 15 分）
#
# AWS の認証は呼ぶ側で（GitHub Actions の OIDC で引き受けたロール）。要る権限：
#   ecs:RunTask・ecs:DescribeTasks・ecs:DescribeTaskDefinition・iam:PassRole（タスクの 2 つのロール）・
#   logs:GetLogEvents
# =====================================================================
set -euo pipefail
: "${CLUSTER:?}" "${TASK_DEFINITION:?}" "${SUBNETS:?}" "${SECURITY_GROUPS:?}"
CONTAINER="${CONTAINER:-migrate}"
MAX_WAIT_MIN="${MAX_WAIT_MIN:-40}"

csv() { printf '%s' "$1" | tr -d ' ' ; }
net="awsvpcConfiguration={subnets=[$(csv "$SUBNETS")],securityGroups=[$(csv "$SECURITY_GROUPS")],assignPublicIp=DISABLED}"

task=$(aws ecs run-task --cluster "$CLUSTER" --task-definition "$TASK_DEFINITION" --launch-type FARGATE \
         --network-configuration "$net" --started-by deploy-migrate \
         --query 'tasks[0].taskArn' --output text)
if [ -z "$task" ] || [ "$task" = "None" ]; then
  echo "ERROR: タスクを起動できませんでした" >&2
  aws ecs run-task --cluster "$CLUSTER" --task-definition "$TASK_DEFINITION" --launch-type FARGATE \
    --network-configuration "$net" --query 'failures' --output json >&2 || true
  exit 1
fi
echo "移行タスク: $task"

status=""
deadline=$(( $(date +%s) + MAX_WAIT_MIN * 60 ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  status=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" --query 'tasks[0].lastStatus' --output text)
  [ "$status" = "STOPPED" ] && break
  sleep 15
done

# ログ（awslogs）を出す。置き場はタスク定義のログ設定から組み立てる。
def=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" --query 'tasks[0].taskDefinitionArn' --output text)
read -r group prefix < <(aws ecs describe-task-definition --task-definition "$def" \
  --query "taskDefinition.containerDefinitions[?name=='$CONTAINER'] | [0].logConfiguration.options.[\"awslogs-group\", \"awslogs-stream-prefix\"]" \
  --output text)
if [ -n "${group:-}" ] && [ "$group" != "None" ]; then
  stream="$prefix/$CONTAINER/${task##*/}"
  echo "---- ログ（$group / $stream）"
  aws logs get-log-events --log-group-name "$group" --log-stream-name "$stream" --start-from-head \
    --query 'events[].message' --output text 2>/dev/null | tr '\t' '\n' || echo "（ログを読めませんでした）"
  echo "----"
fi

if [ "$status" != "STOPPED" ]; then
  echo "ERROR: ${MAX_WAIT_MIN} 分で終わりませんでした（タスクは動いたまま。$task）" >&2
  exit 1
fi
code=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" \
         --query "tasks[0].containers[?name=='$CONTAINER'] | [0].exitCode" --output text)
reason=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" --query 'tasks[0].stoppedReason' --output text)
if [ "$code" != "0" ]; then
  echo "ERROR: 移行が失敗しました（終了コード ${code}、${reason}）" >&2
  exit 1
fi
echo "移行が終わりました"
