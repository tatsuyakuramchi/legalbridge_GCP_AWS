#!/usr/bin/env bash
# =====================================================================
# タスク定義の新しい版を登録し、その ARN を標準出力に出す（GitHub Actions のデプロイの段から呼ぶ）。
# 今の最新版をもとに、指定したコンテナのイメージと環境変数だけを差し替える。
# それ以外（メモリ・シークレット・ロール・ログ）は Terraform が作ったままを引き継ぐ。
#
#   FAMILY      タスク定義の family（例 legalbridge-v3）
#   CONTAINER   差し替えるコンテナ名（例 v3）
#   IMAGE       新しいイメージ（リポジトリ:タグ）
#   引数        KEY=VALUE を並べると、その環境変数を足すか上書きする
#
#   例） FAMILY=legalbridge-v3 CONTAINER=v3 IMAGE=...:abc123 \
#          infra/aws/render-task-def.sh APP_REVISION=abc123 GIT_SHA=abc123
#
# 要る権限：ecs:DescribeTaskDefinition・ecs:RegisterTaskDefinition・iam:PassRole（タスクの 2 つのロール）
# =====================================================================
set -euo pipefail
: "${FAMILY:?}" "${CONTAINER:?}" "${IMAGE:?}"

env_json='[]'
for kv in "$@"; do
  case "$kv" in
    *=*) ;;
    *) echo "ERROR: KEY=VALUE の形ではありません: $kv" >&2; exit 2 ;;
  esac
  env_json=$(jq -c --arg k "${kv%%=*}" --arg v "${kv#*=}" '. + [{name: $k, value: $v}]' <<<"$env_json")
done

current=$(aws ecs describe-task-definition --task-definition "$FAMILY" --query taskDefinition --output json)

if ! jq -e --arg c "$CONTAINER" 'any(.containerDefinitions[]; .name == $c)' <<<"$current" >/dev/null; then
  echo "ERROR: $FAMILY にコンテナ $CONTAINER がありません" >&2
  exit 1
fi

# 読み取り専用の項目を落とし、イメージと環境変数を差し替える。
# 同じ名前の環境変数は新しい値で置き換え、無ければ足す。
next=$(jq -c --arg c "$CONTAINER" --arg img "$IMAGE" --argjson env "$env_json" '
  del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities,
      .registeredAt, .registeredBy, .deregisteredAt)
  | .containerDefinitions |= map(
      if .name == $c then
        .image = $img
        | .environment = (
            ((.environment // []) | map(select(.name as $n | ($env | map(.name) | index($n)) == null)))
            + $env
            | sort_by(.name))
      else . end)
' <<<"$current")

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
printf '%s' "$next" >"$tmp"
aws ecs register-task-definition --cli-input-json "file://$tmp" \
  --query 'taskDefinition.taskDefinitionArn' --output text
