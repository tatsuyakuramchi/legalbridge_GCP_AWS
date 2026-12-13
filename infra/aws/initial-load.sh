#!/usr/bin/env bash
# =====================================================================
# 切替のとき 1 回だけ：Cloud SQL の中身を RDS へ入れ、行数で突き合わせる。
#
#   1. 元（Cloud SQL）の拡張機能を先（RDS）にも作る（pg_dump -n は拡張機能を写さない）
#   2. 元のスキーマ（既定 v3 と lb_ops）を pg_dump -Fc で取る。元には読み取り専用でつなぐ
#   3. 先にランタイムロールが無ければ作り、pg_restore で入れる（持ち主は先の管理者。権限は持ち込まない）
#   4. infra/v3/003_grants.sql でランタイムロールの権限を当てる → ANALYZE
#   5. 表ごとの行数（count(*)）を元と先で数えて突き合わせる。1 つでも違えば 0 以外で終わる
#
# 練習（本番を止めずに）でも本番の切替でも同じものを流す。本番の切替は、元への書き込みを
# 止めてから（Cloud Run を止める・READ_ONLY）流す。止めずに流すと行数が合わない。
#
# つなぎ方：どちらも「届く口」を渡す（この中でトンネルは張らない）。
#   元：Cloud SQL Auth Proxy（infra/gcp/start-sql-proxy.sh・ops コンテナ）
#   先：SSM のポート転送（infra/local の ops-aws の rds-tunnel、または aws ssm start-session）
#
#   SRC_HOST SRC_PORT SRC_DB SRC_USER SRC_PASSWORD     元（表を全部読めるロール。postgres など）
#   DST_HOST DST_PORT DST_DB DST_USER DST_PASSWORD     先（RDS のマスターユーザー）
#   DST_SSLMODE      既定 verify-full。トンネル越し（127.0.0.1）なら verify-ca（名前は合わないので CA だけ確かめる）
#   DST_SSLROOTCERT  既定 /etc/ssl/certs/rds-global-bundle.pem
#   SRC_SSLMODE      元の SSL（既定は libpq の既定 = prefer）。切戻しで RDS → Cloud SQL に使うときは
#                    元が RDS なので verify-ca（トンネル越し）、先は Cloud SQL Auth Proxy なので DST_SSLMODE=disable
#   SRC_SSLROOTCERT  既定は DST_SSLROOTCERT と同じ
#   RUNTIME_PASSWORD legalbridge_v3_runtime を作るときのパスワード（既にあれば使わない）
#   SCHEMAS          写すスキーマ（既定 "v3 lb_ops"。元に無いものは飛ばす）。search-api が読む V1・V2 の旧表
#                    （legacy_v2。203_retire_v2_schema.sql で public から移したもの）は元が違うので別に流す：SCHEMAS=legacy_v2
#   OUT              取ったファイルの置き場（既定 ./initial-load-<時点>）
#   JOBS             pg_restore の並列数（既定 4）
#
# 先に同じ名前のスキーマがあれば止まる（上書きしない）。やり直すときは先のスキーマを消してから。
#
# 元が予備系（PC のローカル DB）でもよい。予備系で書いている間（ops backup-begin の後）は、v3 の表に
# 記録の引き金（zz_backup_capture。関数は v3 の外の backup スキーマ）が付いている。先では要らず、
# 関数も無いので、その引き金だけを入れずに戻す（元は変えない）。id は 10 億番台、予備系で振った
# 文書番号は 9000 番台のまま写る（本番の連番はそれを数えずに続く。core/numbering.ts）。
# =====================================================================
set -euo pipefail
die() { echo "ERROR: $*" >&2; exit 1; }
log() { echo "[$(date '+%H:%M:%S')] $*"; }

: "${SRC_HOST:?}" "${SRC_USER:?}" "${SRC_PASSWORD:?}" "${DST_HOST:?}" "${DST_USER:?}" "${DST_PASSWORD:?}"
SRC_PORT="${SRC_PORT:-5432}"; SRC_DB="${SRC_DB:-legalbridge}"
DST_PORT="${DST_PORT:-5432}"; DST_DB="${DST_DB:-legalbridge}"
DST_SSLMODE="${DST_SSLMODE:-verify-full}"
DST_SSLROOTCERT="${DST_SSLROOTCERT:-/etc/ssl/certs/rds-global-bundle.pem}"
SCHEMAS="${SCHEMAS:-v3 lb_ops}"
JOBS="${JOBS:-4}"
STAMP="$(TZ=Asia/Tokyo date '+%Y%m%d_%H%M')"
OUT="${OUT:-./initial-load-$STAMP}"
HERE="$(cd "$(dirname "$0")" && pwd)"
V3="${V3:-$HERE/../v3}"

for s in $SCHEMAS; do [[ "$s" =~ ^[a-z_][a-z0-9_]*$ ]] || die "スキーマ名の形が違います: $s"; done
[ -f "$V3/003_grants.sql" ] || die "$V3/003_grants.sql がありません（V3= で infra/v3 を指す）"
case "$DST_SSLMODE" in verify-*) [ -f "$DST_SSLROOTCERT" ] || die "RDS の CA 束がありません: $DST_SSLROOTCERT" ;; esac
SRC_SSLMODE="${SRC_SSLMODE:-${PGSSLMODE:-prefer}}"
SRC_SSLROOTCERT="${SRC_SSLROOTCERT:-$DST_SSLROOTCERT}"
case "$SRC_SSLMODE" in verify-*) [ -f "$SRC_SSLROOTCERT" ] || die "元の CA 束がありません: $SRC_SSLROOTCERT" ;; esac

# 元は読むだけ。先は SSL で。接続は関数に閉じ込め、PG* の環境変数を外へ漏らさない。
# CA 束は verify-* のときだけ渡す（require に CA 束を渡すと libpq は証明書まで確かめる）。
src_ca=""; case "$SRC_SSLMODE" in verify-*) src_ca="$SRC_SSLROOTCERT" ;; esac
src() { PGHOST="$SRC_HOST" PGPORT="$SRC_PORT" PGDATABASE="$SRC_DB" PGUSER="$SRC_USER" PGPASSWORD="$SRC_PASSWORD" \
        PGSSLMODE="$SRC_SSLMODE" PGSSLROOTCERT="${src_ca:-${PGSSLROOTCERT:-}}" \
        PGOPTIONS="-c default_transaction_read_only=on" "$@"; }
dst_ca=""; case "$DST_SSLMODE" in verify-*) dst_ca="$DST_SSLROOTCERT" ;; esac
dst() { PGHOST="$DST_HOST" PGPORT="$DST_PORT" PGDATABASE="$DST_DB" PGUSER="$DST_USER" PGPASSWORD="$DST_PASSWORD" \
        PGSSLMODE="$DST_SSLMODE" PGSSLROOTCERT="${dst_ca:-${PGSSLROOTCERT:-}}" "$@"; }

schema_list_sql() { local s q=""; for s in $SCHEMAS; do q="${q:+$q, }'$s'"; done; echo "$q"; }

# 表ごとの行数（推定値は使わない）。infra/gcp/dump-for-local.sh と同じ数え方。
count_rows() {
  "$@" psql -X -Atq -F $'\t' <<SQL
SELECT n.nspname, c.relname,
       (xpath('/row/n/text()',
              query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text::bigint
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p') AND n.nspname IN ($(schema_list_sql))
 ORDER BY 1, 2;
SQL
}

mkdir -p "$OUT"; chmod 700 "$OUT"

log "つなぎ先を確かめる"
src psql -X -Atq -c "SELECT '元: ' || current_user || '@' || current_database() || '（PostgreSQL ' || current_setting('server_version') || '）'" \
  || die "元（$SRC_HOST:$SRC_PORT）につながりません"
dst psql -X -Atq -c "SELECT '先: ' || current_user || '@' || current_database() || '（PostgreSQL ' || current_setting('server_version') || '）'" \
  || die "先（$DST_HOST:$DST_PORT）につながりません（SSL なら DST_SSLMODE・DST_SSLROOTCERT を確かめる）"

src_major=$(src psql -X -Atq -c "SHOW server_version_num" | cut -c1-2)
dst_major=$(dst psql -X -Atq -c "SHOW server_version_num" | cut -c1-2)
[ "$dst_major" -ge "$src_major" ] || die "先の PostgreSQL（$dst_major）が元（$src_major）より古い"

present=$(src psql -X -Atq -c "SELECT string_agg(nspname, ' ' ORDER BY nspname) FROM pg_namespace WHERE nspname IN ($(schema_list_sql))")
[ -n "$present" ] || die "元に写すスキーマがありません（$SCHEMAS）"
log "写すスキーマ: $present"
already=$(dst psql -X -Atq -c "SELECT string_agg(nspname, ' ') FROM pg_namespace WHERE nspname IN ($(schema_list_sql))")
[ -z "$already" ] || die "先にもうスキーマがあります（$already）。上書きはしません。やり直すなら先で DROP SCHEMA ... CASCADE してから"

log "1. 拡張機能をそろえる"
src psql -X -Atq -F ' ' -c "SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
                              WHERE e.extname <> 'plpgsql' ORDER BY 1" > "$OUT/extensions.txt"
while read -r ext nsp; do
  [ -z "$ext" ] && continue
  log "  $ext（$nsp）"
  dst psql -X -q -v ON_ERROR_STOP=1 -v ext="$ext" -v nsp="$nsp" \
    <<< "SELECT format('CREATE EXTENSION IF NOT EXISTS %I WITH SCHEMA %I', :'ext', :'nsp') \gexec" \
    || die "拡張機能 $ext を作れません（RDS で使えるか・パラメータグループを確かめる）"
done < "$OUT/extensions.txt"

log "2. 元を取る"
count_rows src > "$OUT/rowcounts_src.tsv"
log "  行数（元）: $(wc -l < "$OUT/rowcounts_src.tsv") 表"
nargs=(); for s in $present; do nargs+=(-n "$s"); done
src pg_dump -Fc --no-owner --no-privileges "${nargs[@]}" -f "$OUT/load.dump" || die "pg_dump が失敗しました"
sha256sum "$OUT/load.dump" > "$OUT/SHA256SUMS"
log "  $(du -h "$OUT/load.dump" | cut -f1)"

# 予備系の記録の引き金は入れない（上の説明）。それ以外は全部入れる。
pg_restore -l "$OUT/load.dump" > "$OUT/restore.list"
skipped=$(grep -cE ' TRIGGER [a-z_0-9]+ [^ ]+ zz_backup_capture ' "$OUT/restore.list" || true)
if [ "${skipped:-0}" -gt 0 ]; then
  sed -i -E 's/^([^;]*; [0-9]+ [0-9]+ TRIGGER [a-z_0-9]+ [^ ]+ zz_backup_capture .*)$/;\1/' "$OUT/restore.list"
  log "  予備系の記録の引き金 ${skipped} 個は入れない（元は予備系で書き込み中）"
  open_session=$(src psql -X -Atq -c "SELECT id || '（' || to_char(started_at, 'YYYY-MM-DD HH24:MI') || ' から、変更 ' ||
                   (SELECT count(*) FROM backup.changes c WHERE c.session_id = s.id) || ' 件）'
                   FROM backup.sessions s WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1" 2>/dev/null || true)
  [ -z "$open_session" ] || log "  予備系の記録 $open_session の分も含めて写す（GCP の本番には入っていない）"
fi

log "3. 先へ入れる"
if [ -z "$(dst psql -X -Atq -c "SELECT 1 FROM pg_roles WHERE rolname = 'legalbridge_v3_runtime'")" ]; then
  [ -n "${RUNTIME_PASSWORD:-}" ] || die "先に legalbridge_v3_runtime がありません。RUNTIME_PASSWORD を渡す（作ります）"
  dst psql -X -q -v ON_ERROR_STOP=1 -v pw="$RUNTIME_PASSWORD" \
    <<< "SELECT format('CREATE ROLE legalbridge_v3_runtime LOGIN PASSWORD %L', :'pw') \gexec"
  log "  legalbridge_v3_runtime を作りました"
fi
dst pg_restore --no-owner --no-privileges --exit-on-error -j "$JOBS" -L "$OUT/restore.list" -d "$DST_DB" "$OUT/load.dump" \
  || die "pg_restore が失敗しました（先のスキーマを消してからやり直す）"

log "4. 権限と統計"
dst psql -X -q -v ON_ERROR_STOP=1 -v confirm_v3_grants=GRANT_V3_RUNTIME -f "$V3/003_grants.sql" >/dev/null
dst psql -X -q -c "ANALYZE"

log "5. 行数を突き合わせる"
count_rows dst > "$OUT/rowcounts_dst.tsv"
if diff -u "$OUT/rowcounts_src.tsv" "$OUT/rowcounts_dst.tsv" > "$OUT/rowcounts.diff"; then
  log "一致しました（$(wc -l < "$OUT/rowcounts_src.tsv") 表、$(awk -F'\t' '{s+=$3} END {print s}' "$OUT/rowcounts_src.tsv") 行）"
  rm -f "$OUT/rowcounts.diff"
else
  cat "$OUT/rowcounts.diff" >&2
  die "行数が合いません（$OUT/rowcounts.diff）。元への書き込みが止まっていたかを確かめる"
fi
log "終わり。次は移行タスク（run-migrate-task.sh）で catchup を流し、何も変わらないことを確かめる"
