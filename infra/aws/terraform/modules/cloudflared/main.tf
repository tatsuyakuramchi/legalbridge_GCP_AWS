# 構成 A：Cloudflare Tunnel のコネクタ（cloudflared）を ECS で 2 つ動かす（片方が落ちても通る）。
# トークンは Cloudflare のダッシュボードでトンネルを作ると出る。Secrets Manager に手で入れる。

variable "name" { type = string }
variable "region" { type = string }
variable "cluster_arn" { type = string }
variable "subnet_ids" { type = list(string) }
variable "security_group_id" { type = string }
variable "execution_role_arn" { type = string }
variable "tunnel_token_secret_arn" { type = string }
variable "image" {
  description = "cloudflared のイメージ。版を決めたら固定する"
  type        = string
  default     = "cloudflare/cloudflared:latest"
}
variable "desired_count" {
  type    = number
  default = 2
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/ecs/${var.name}/cloudflared"
  retention_in_days = 30
}

resource "aws_ecs_task_definition" "this" {
  family                   = "${var.name}-cloudflared"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = var.execution_role_arn
  container_definitions = jsonencode([{
    name      = "cloudflared"
    image     = var.image
    essential = true
    command   = ["tunnel", "--no-autoupdate", "--metrics", "0.0.0.0:2000", "run"]
    secrets   = [{ name = "TUNNEL_TOKEN", valueFrom = var.tunnel_token_secret_arn }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.this.name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "cloudflared"
      }
    }
  }])
}

resource "aws_ecs_service" "this" {
  name            = "cloudflared"
  cluster         = var.cluster_arn
  task_definition = aws_ecs_task_definition.this.arn
  desired_count   = var.desired_count
  launch_type     = "FARGATE"
  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [var.security_group_id]
    assign_public_ip = false
  }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
}
