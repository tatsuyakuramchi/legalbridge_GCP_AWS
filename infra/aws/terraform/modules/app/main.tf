# ECS（Fargate）で V3・search-api を動かす。DB 移行の単発タスク（infra/aws/migrate）の定義もここで作る。
#
# - イメージは ECR。タスク定義の最初の 1 つは Terraform が作り、以後は GitHub Actions が新しいリビジョンを
#   登録してサービスを更新する（ここではタスク定義の変化を無視する）
# - search-api → V3（支払Excel発行）は Service Connect で VPC の中だけで届く（http://legalbridge-v3:8080）
# - RDS へは SSL（verify-full）。イメージに RDS の CA 束を足して NODE_EXTRA_CA_CERTS で指す（infra/aws/images）

locals {
  repos = ["legalbridge-v3", "legalbridge-search-api", "legalbridge-migrate"]

  rds_ca = "/etc/ssl/certs/rds-global-bundle.pem"
  db_ssl = { PGSSLMODE = "verify-full", NODE_EXTRA_CA_CERTS = local.rds_ca }

  v3_environment = merge(
    {
      NODE_ENV    = "production"
      PORT        = "8080"
      DB_SCHEMA   = "v3"
      DB_HOST     = var.db.host
      DB_PORT     = tostring(var.db.port)
      DB_NAME     = var.db.name
      DB_USER     = "legalbridge_v3_runtime"
      DB_POOL_MAX = "5"
      AWS_REGION  = var.region
    },
    local.db_ssl, var.edge_environment, var.google_wif, var.v3.environment
  )

  search_api_environment = merge(
    {
      NODE_ENV        = "production"
      PORT            = "8080"
      DB_HOST         = var.db.host
      DB_PORT         = tostring(var.db.port)
      DB_NAME         = var.db.name
      AWS_REGION      = var.region
      V3_INTERNAL_URL = "http://legalbridge-v3:8080"
      # search-api の SQL はスキーマ名を書かない。V1・V2 の旧表は 203_retire_v2_schema.sql で legacy_v2 に移した
      PGOPTIONS = "-c search_path=legacy_v2,public"
    },
    local.db_ssl, var.edge_environment, var.google_wif, var.search_api.environment
  )

  # シークレットの ARN（":キー::" の付いたものは元の ARN にする）。実行ロールに読ませる。
  secret_value_froms = concat(values(var.v3.secrets), values(var.search_api.secrets), [var.db.master_user_secret_arn])
  secret_arns        = distinct(concat([for v in local.secret_value_froms : join(":", slice(split(":", v), 0, 7))], var.extra_secret_arns))

  env_list = { for svc, env in {
    v3         = local.v3_environment
    search_api = local.search_api_environment
  } : svc => [for k in sort(keys(env)) : { name = k, value = env[k] }] }
}

data "aws_caller_identity" "current" {}

# ---------------------------------------------------------------- ECR
resource "aws_ecr_repository" "this" {
  for_each             = toset(local.repos)
  name                 = each.value
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
}

resource "aws_ecr_lifecycle_policy" "this" {
  for_each   = aws_ecr_repository.this
  repository = each.value.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "keep last 30 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 30 }
      action       = { type = "expire" }
    }]
  })
}

# ---------------------------------------------------------------- クラスタ・ログ
resource "aws_ecs_cluster" "this" {
  name = var.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

resource "aws_service_discovery_http_namespace" "this" {
  name        = "${var.name}.internal"
  description = "Service Connect（search-api → V3）"
}

resource "aws_cloudwatch_log_group" "this" {
  for_each          = toset(["v3", "search-api", "migrate"])
  name              = "/ecs/${var.name}/${each.value}"
  retention_in_days = var.log_retention_days
}

# ---------------------------------------------------------------- IAM
data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

# 実行ロール：イメージを取る・ログを書く・シークレットを読む（コンテナを起こすときだけ使う）
resource "aws_iam_role" "execution" {
  name               = "${var.name}-ecs-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "execution_secrets" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = local.secret_arns
  }
}

resource "aws_iam_role_policy" "execution_secrets" {
  name   = "read-secrets"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution_secrets.json
}

# タスクロール：アプリが使う権限。V3・search-api は AWS の API をほぼ使わない。
# このロールが Google の Workload Identity の「本人」になる（envs/google でこの ARN を許す）。
resource "aws_iam_role" "task" {
  for_each           = toset(["v3", "search-api", "migrate"])
  name               = "${var.name}-${each.value}-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

# ECS Exec（障害のときにコンテナに入る）。V3・search-api だけ。
data "aws_iam_policy_document" "exec" {
  statement {
    actions = [
      "ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel",
      "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "exec" {
  for_each = toset(["v3", "search-api"])
  name     = "ecs-exec"
  role     = aws_iam_role.task[each.value].id
  policy   = data.aws_iam_policy_document.exec.json
}

# ---------------------------------------------------------------- SG
resource "aws_security_group" "tasks" {
  name        = "${var.name}-tasks"
  description = "V3 and search-api tasks"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "tasks_from_alb" {
  security_group_id            = aws_security_group.tasks.id
  referenced_security_group_id = var.alb_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}

# search-api → V3（Service Connect）
resource "aws_vpc_security_group_ingress_rule" "tasks_from_tasks" {
  security_group_id            = aws_security_group.tasks.id
  referenced_security_group_id = aws_security_group.tasks.id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}

resource "aws_vpc_security_group_egress_rule" "tasks" {
  security_group_id = aws_security_group.tasks.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

resource "aws_security_group" "migrate" {
  name        = "${var.name}-migrate"
  description = "DB migrate one-off task (egress only)"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_egress_rule" "migrate" {
  security_group_id = aws_security_group.migrate.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

# ---------------------------------------------------------------- タスク定義
locals {
  log_options = { for k, g in aws_cloudwatch_log_group.this : k => {
    logDriver = "awslogs"
    options = {
      "awslogs-group"         = g.name
      "awslogs-region"        = var.region
      "awslogs-stream-prefix" = k
    }
  } }
}

resource "aws_ecs_task_definition" "v3" {
  family                   = "${var.name}-v3"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.v3.cpu
  memory                   = var.v3.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task["v3"].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name             = "v3"
    image            = "${aws_ecr_repository.this["legalbridge-v3"].repository_url}:${var.image_tag}"
    essential        = true
    portMappings     = [{ name = "http", containerPort = 8080, protocol = "tcp", appProtocol = "http" }]
    environment      = local.env_list.v3
    secrets          = [for k in sort(keys(var.v3.secrets)) : { name = k, valueFrom = var.v3.secrets[k] }]
    logConfiguration = local.log_options["v3"]
    # Chromium（PDF）の子プロセスを刈り取る
    linuxParameters = { initProcessEnabled = true }
  }])
}

resource "aws_ecs_task_definition" "search_api" {
  family                   = "${var.name}-search-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.search_api.cpu
  memory                   = var.search_api.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task["search-api"].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name             = "search-api"
    image            = "${aws_ecr_repository.this["legalbridge-search-api"].repository_url}:${var.image_tag}"
    essential        = true
    portMappings     = [{ name = "http", containerPort = 8080, protocol = "tcp", appProtocol = "http" }]
    environment      = local.env_list.search_api
    secrets          = [for k in sort(keys(var.search_api.secrets)) : { name = k, valueFrom = var.search_api.secrets[k] }]
    logConfiguration = local.log_options["search-api"]
    linuxParameters  = { initProcessEnabled = true }
  }])
}

# DB 移行（infra/aws/deploy-migrate-ecs.sh）。表の持ち主＝RDS のマスターユーザーでつなぐ。
resource "aws_ecs_task_definition" "migrate" {
  family                   = "${var.name}-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task["migrate"].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name      = "migrate"
    image     = "${aws_ecr_repository.this["legalbridge-migrate"].repository_url}:${var.image_tag}"
    essential = true
    environment = [
      { name = "MIGRATE", value = "on" },
      { name = "PGHOST", value = var.db.host },
      { name = "PGPORT", value = tostring(var.db.port) },
      { name = "PGDATABASE", value = var.db.name },
      { name = "PGUSER", value = var.db.master_username },
    ]
    secrets          = [{ name = "PGPASSWORD", valueFrom = "${var.db.master_user_secret_arn}:password::" }]
    logConfiguration = local.log_options["migrate"]
  }])
}

# ---------------------------------------------------------------- サービス
resource "aws_ecs_service" "v3" {
  name                   = "legalbridge-v3"
  cluster                = aws_ecs_cluster.this.id
  task_definition        = aws_ecs_task_definition.v3.arn
  desired_count          = var.v3.desired_count
  launch_type            = "FARGATE"
  enable_execute_command = true
  # 起動直後（Chromium・DB の接続）にヘルスチェックで落とされないように
  health_check_grace_period_seconds = 120

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = var.v3_target_group_arn
    container_name   = "v3"
    container_port   = 8080
  }
  service_connect_configuration {
    enabled   = true
    namespace = aws_service_discovery_http_namespace.this.arn
    service {
      port_name      = "http"
      discovery_name = "legalbridge-v3"
      client_alias {
        port     = 8080
        dns_name = "legalbridge-v3"
      }
    }
  }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  lifecycle {
    ignore_changes = [task_definition]
  }
}

resource "aws_ecs_service" "search_api" {
  name                              = "legalbridge-search-api"
  cluster                           = aws_ecs_cluster.this.id
  task_definition                   = aws_ecs_task_definition.search_api.arn
  desired_count                     = var.search_api.desired_count
  launch_type                       = "FARGATE"
  enable_execute_command            = true
  health_check_grace_period_seconds = 120

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = var.search_api_target_group_arn
    container_name   = "search-api"
    container_port   = 8080
  }
  # 呼ぶ側だけ（legalbridge-v3 の名前を引けるようにする）
  service_connect_configuration {
    enabled   = true
    namespace = aws_service_discovery_http_namespace.this.arn
  }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  lifecycle {
    ignore_changes = [task_definition]
  }
}
