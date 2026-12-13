# RDS for PostgreSQL。Cloud SQL と同じメジャーバージョン・SSL 必須・自動バックアップ 14 日（その間 PITR できる）。
# マスターユーザーのパスワードは RDS が Secrets Manager で持つ（manage_master_user_password）。値はコードに出ない。

variable "name" { type = string }
variable "vpc_id" { type = string }
variable "subnet_ids" { type = list(string) }
variable "allowed_security_group_ids" {
  description = "5432 番に届いてよいもの（名前 → SG。ECS のタスク・移行タスク・踏み台）。名前は固定の文字列にする（for_each のキー）"
  type        = map(string)
}
variable "engine_version" {
  description = "Cloud SQL と同じメジャーバージョン（infra/local と同じ 17）"
  type        = string
  default     = "17"
}
variable "instance_class" {
  type    = string
  default = "db.t4g.medium"
}
variable "allocated_storage" {
  type    = number
  default = 50
}
variable "max_allocated_storage" {
  type    = number
  default = 200
}
variable "multi_az" {
  type    = bool
  default = false
}
variable "database_name" {
  type    = string
  default = "legalbridge"
}
variable "master_username" {
  type    = string
  default = "postgres_admin"
}
variable "backup_retention_days" {
  type    = number
  default = 14
}
variable "deletion_protection" {
  type    = bool
  default = true
}

resource "aws_security_group" "db" {
  name        = "${var.name}-db"
  description = "RDS: 5432 from app tasks, migrate task and SSM bastion only"
  vpc_id      = var.vpc_id
  tags        = { Name = "${var.name}-db" }
}

resource "aws_vpc_security_group_ingress_rule" "db" {
  for_each                     = var.allowed_security_group_ids
  security_group_id            = aws_security_group.db.id
  referenced_security_group_id = each.value
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

resource "aws_db_subnet_group" "this" {
  name       = var.name
  subnet_ids = var.subnet_ids
}

resource "aws_db_parameter_group" "this" {
  name   = "${var.name}-pg${split(".", var.engine_version)[0]}"
  family = "postgres${split(".", var.engine_version)[0]}"

  # SSL でない接続は断る（アプリ・移行・予備系とも SSL でつなぐ。docs/aws/README.md 4.5 章）。
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
  # 遅い問い合わせ（2 秒以上）をログに出す。
  parameter {
    name  = "log_min_duration_statement"
    value = "2000"
  }
  parameter {
    name  = "timezone"
    value = "Asia/Tokyo"
  }
}

resource "aws_db_instance" "this" {
  identifier     = var.name
  engine         = "postgres"
  engine_version = var.engine_version
  instance_class = var.instance_class

  db_name                     = var.database_name
  username                    = var.master_username
  manage_master_user_password = true

  allocated_storage     = var.allocated_storage
  max_allocated_storage = var.max_allocated_storage
  storage_type          = "gp3"
  storage_encrypted     = true

  multi_az               = var.multi_az
  db_subnet_group_name   = aws_db_subnet_group.this.name
  vpc_security_group_ids = [aws_security_group.db.id]
  publicly_accessible    = false
  parameter_group_name   = aws_db_parameter_group.this.name

  # 03:00 JST（18:00 UTC）にバックアップ。GCP 版の保守体制説明書 §0-3 と同じ。
  backup_retention_period = var.backup_retention_days
  backup_window           = "18:00-18:30"
  maintenance_window      = "sun:19:00-sun:20:00"
  copy_tags_to_snapshot   = true

  auto_minor_version_upgrade      = true
  enabled_cloudwatch_logs_exports = ["postgresql"]
  performance_insights_enabled    = true

  deletion_protection       = var.deletion_protection
  skip_final_snapshot       = false
  final_snapshot_identifier = "${var.name}-final"

  lifecycle {
    # メジャーバージョンの更新は手で（apply で勝手に上げない）。
    ignore_changes = [engine_version]
  }
}

output "endpoint" { value = aws_db_instance.this.address }
output "port" { value = aws_db_instance.this.port }
output "database_name" { value = aws_db_instance.this.db_name }
output "identifier" { value = aws_db_instance.this.identifier }
output "allocated_storage" { value = aws_db_instance.this.allocated_storage }
output "security_group_id" { value = aws_security_group.db.id }
output "master_user_secret_arn" {
  description = "マスターユーザーの資格情報（RDS が管理。JSON の username・password）"
  value       = aws_db_instance.this.master_user_secret[0].secret_arn
}
