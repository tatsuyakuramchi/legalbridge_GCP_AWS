#!/usr/bin/env bash
# =====================================================================
# ECS のサービスを新しいタスク定義に切り替え、落ち着くまで待つ（GitHub Actions のデプロイの段から呼ぶ）。
# 切り替えに失敗するとサービスは前の版へ戻る（Terraform で circuit breaker の rollback を入れてある）。
# 戻った場合も失敗として 0 以外で終わる。
#
#   CLUSTER           ECS のクラスタ名
#   SERVICE           サービス名（例 legalbridge-v3）
#   TASK_DEFINITION   新しいタスク定義の ARN（render-task-def.sh の出力）
#   MAX_WAIT_MIN      待つ上限（既定 30 分）
#
# 要る権限：ecs:UpdateService・ecs:DescribeServices・iam:PassRole
# =====================================================================
set -euo pipefail
: "${CLUSTER:?}" "${SERVICE:?}" "${TASK_DEFINITION:?}"
MAX_WAIT_MIN="${MAX_WAIT_MIN:-30}"

aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" \
  --task-definition "$TASK_DEFINITION" --query 'service.serviceName' --output text >/dev/null
echo "$SERVICE を $TASK_DEFINITION に切り替えます"

# aws ecs wait services-stable は 10 分で諦めるので、自分で見る。
# PRIMARY の展開（今の版）の rolloutState を見る：COMPLETED で成功、FAILED で失敗。
# rollback が起きると PRIMARY は前の版になるので、タスク定義が違うことでも分かる。
deadline=$(( $(date +%s) + MAX_WAIT_MIN * 60 ))
state=""
while [ "$(date +%s)" -lt "$deadline" ]; do
  read -r td state running desired < <(aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" \
    --query "services[0].deployments[?status=='PRIMARY'] | [0].[taskDefinition, rolloutState, runningCount, desiredCount]" \
    --output text)
  echo "  $(date +%H:%M:%S) ${state:-?} 動作 ${running:-?}/${desired:-?}"
  if [ "$td" != "$TASK_DEFINITION" ]; then
    echo "ERROR: $SERVICE は前の版に戻りました（$td）" >&2
    state=ROLLED_BACK
    break
  fi
  case "$state" in COMPLETED|FAILED) break ;; esac
  sleep 15
done

if [ "$state" != "COMPLETED" ]; then
  echo "---- 直近のイベント" >&2
  aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" \
    --query 'services[0].events[:10].[createdAt, message]' --output text >&2 || true
  [ "$state" = "ROLLED_BACK" ] || [ "$state" = "FAILED" ] \
    || echo "ERROR: ${MAX_WAIT_MIN} 分で落ち着きませんでした（状態 ${state:-不明}）" >&2
  exit 1
fi
echo "$SERVICE の切り替えが終わりました"
