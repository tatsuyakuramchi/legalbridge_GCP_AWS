# 入口（構成 A・B）で共通のターゲットグループ。V3 は /health、search-api は /api/status で生死を見る。

variable "name" { type = string }
variable "vpc_id" { type = string }
variable "protocol" {
  type    = string
  default = "HTTP"
}

resource "aws_lb_target_group" "v3" {
  name                 = "${var.name}-v3"
  port                 = 8080
  protocol             = var.protocol
  target_type          = "ip"
  vpc_id               = var.vpc_id
  deregistration_delay = 30
  health_check {
    path                = "/health"
    matcher             = "200"
    interval            = 30
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_target_group" "search_api" {
  name                 = "${var.name}-search"
  port                 = 8080
  protocol             = var.protocol
  target_type          = "ip"
  vpc_id               = var.vpc_id
  deregistration_delay = 30
  health_check {
    path                = "/api/status"
    matcher             = "200"
    interval            = 30
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

output "v3_target_group_arn" { value = aws_lb_target_group.v3.arn }
output "search_api_target_group_arn" { value = aws_lb_target_group.search_api.arn }
output "v3_target_group_arn_suffix" { value = aws_lb_target_group.v3.arn_suffix }
