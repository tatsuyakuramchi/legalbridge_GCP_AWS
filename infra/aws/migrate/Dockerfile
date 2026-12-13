# DB 移行の単発タスク（ECS）のイメージ。GCP 版の Cloud Build の migrate の段の代わり。
#   中身：psql（17）と infra/v3 の SQL と RDS の CA 束。アプリのイメージとは分ける
#   （アプリに psql を入れない。SQL を足しただけのときもアプリを作り直さずに済む）。
#
#   作り方（リポジトリの直下で）：
#     docker build -f infra/aws/migrate/Dockerfile -t legalbridge-migrate .
#   走らせ方：infra/aws/run-migrate-task.sh（GitHub Actions から）
FROM postgres:17-bookworm

# RDS の証明書を確かめるための CA 束（全リージョン分）。PGSSLROOTCERT で指す。
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem

COPY infra/v3/ /migrate/v3/
COPY infra/aws/deploy-migrate-ecs.sh /migrate/deploy-migrate-ecs.sh

# 表の持ち主のロールでつなぐのは DB 側。コンテナの中は root でなくてよい。
USER postgres
ENTRYPOINT ["bash", "/migrate/deploy-migrate-ecs.sh"]
