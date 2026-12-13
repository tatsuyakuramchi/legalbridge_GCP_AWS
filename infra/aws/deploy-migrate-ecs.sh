#!/usr/bin/env bash
# =====================================================================
# ECS の単発タスクで、RDS を今のコードにそろえる（infra/v3/deploy-migrate.sh を流す）。
# GCP 版の infra/v3/deploy-migrate-cloudbuild.sh の AWS 版。中身の SQL と流し方は同じ。
#
# タスク定義で渡すもの：
#   MIGRATE=on                    on のときだけ動く（止めたいときは off）
#   PGHOST / PGPORT / PGDATABASE  RDS のエンドポイント
#   PGUSER                        表の持ち主のロール（RDS のマスターユーザーなど）
#   PGPASSWORD                    Secrets Manager から（タスク定義の secrets。RDS が管理するシークレットなら
#                                 "<シークレットの ARN>:password::" で JSON の password だけを渡せる）
# SSL は既定で verify-full（RDS の CA 束で、宛先の名前まで確かめる）。
# 先に initial-load.sh で中身を入れておく（v3 スキーマが無い DB には流せない）。
# =====================================================================
set -euo pipefail

if [ "${MIGRATE:-off}" != "on" ]; then
  echo "DB の移行は止めています（MIGRATE=${MIGRATE:-off}）"
  exit 0
fi
: "${PGHOST:?PGHOST が要ります}" "${PGDATABASE:?PGDATABASE が要ります}" "${PGUSER:?PGUSER が要ります}" \
  "${PGPASSWORD:?PGPASSWORD が要ります（タスク定義の secrets）}"

export PGPORT="${PGPORT:-5432}"
export PGSSLMODE="${PGSSLMODE:-verify-full}"
# CA 束は verify-* のときだけ（require に CA 束を渡すと libpq は証明書まで確かめる）。
case "$PGSSLMODE" in verify-*) export PGSSLROOTCERT="${PGSSLROOTCERT:-/etc/ssl/certs/rds-global-bundle.pem}" ;; esac
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"

here="$(cd "$(dirname "$0")" && pwd)"
v3="${MIGRATE_DIR:-$here/v3}"

for _ in $(seq 1 20); do pg_isready -q && break; sleep 3; done
pg_isready -q || { echo "ERROR: RDS（$PGHOST:$PGPORT）につながりません（セキュリティグループ・サブネットを確かめる）" >&2; exit 1; }

psql -X -Atq -c "SELECT 'つないだ先: ' || current_user || '@' || current_database()
                        || '（PostgreSQL ' || current_setting('server_version') || '、SSL ' || COALESCE((SELECT ssl::text FROM pg_stat_ssl WHERE pid = pg_backend_pid()), '?') || '）'"
MIGRATE_DIR="$v3" bash "$v3/deploy-migrate.sh"
