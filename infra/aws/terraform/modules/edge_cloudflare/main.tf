# 構成 A：Cloudflare あり。ALB は VPC の中だけ（インターネットに出さない）。
#   ブラウザ → Cloudflare Access（ログイン）→ Cloudflare Tunnel → cloudflared（ECS）→ 内部 ALB → ECS
#
# Cloudflare 側（トンネルの公開ホスト名・Access のアプリと方針・/internal/* と /health の Bypass）は
# Cloudflare のダッシュボードで作る（docs/aws/terraform.md）。トンネルのトークンだけを Secrets Manager に入れる。
# V3・search-api は Cf-Access-Jwt-Assertion を確かめる（AUTH_MODE=cloudflare）。

variable "name" { type = string }
variable "vpc_id" { type = string }
variable "app_subnet_ids" { type = list(string) }
variable "app_hostname" { type = string }
variable "search_hostname" { type = string }
variable "idle_timeout_seconds" {
  type    = number
  default = 600
}

# cloudflared のタスク。外（Cloudflare）へ出るだけで、受ける口は無い。
resource "aws_security_group" "cloudflared" {
  name        = "${var.name}-cloudflared"
  description = "cloudflared tasks (egress only)"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_egress_rule" "cloudflared" {
  security_group_id = aws_security_group.cloudflared.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

resource "aws_security_group" "alb" {
  name        = "${var.name}-alb-internal"
  description = "internal ALB: HTTP from cloudflared only"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "alb_from_cloudflared" {
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = aws_security_group.cloudflared.id
  ip_protocol                  = "tcp"
  from_port                    = 80
  to_port                      = 80
}

resource "aws_vpc_security_group_egress_rule" "alb" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

resource "aws_lb" "this" {
  name                       = "${var.name}-int"
  load_balancer_type         = "application"
  internal                   = true
  subnets                    = var.app_subnet_ids
  security_groups            = [aws_security_group.alb.id]
  idle_timeout               = var.idle_timeout_seconds
  drop_invalid_header_fields = true
  enable_deletion_protection = true
}

module "targets" {
  source = "../edge_targets"
  name   = var.name
  vpc_id = var.vpc_id
}

# トンネルの中だけを通る（TLS は Cloudflare とトンネルが受け持つ）。
resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "not found"
      status_code  = "404"
    }
  }
}

resource "aws_lb_listener_rule" "hosts" {
  for_each = {
    v3     = { priority = 100, host = var.app_hostname, tg = module.targets.v3_target_group_arn }
    search = { priority = 110, host = var.search_hostname, tg = module.targets.search_api_target_group_arn }
  }
  listener_arn = aws_lb_listener.http.arn
  priority     = each.value.priority
  condition {
    host_header { values = [each.value.host] }
  }
  action {
    type             = "forward"
    target_group_arn = each.value.tg
  }
}

output "alb_arn" { value = aws_lb.this.arn }
output "alb_arn_suffix" { value = aws_lb.this.arn_suffix }
output "alb_dns_name" { value = aws_lb.this.dns_name }
output "alb_security_group_id" { value = aws_security_group.alb.id }
output "cloudflared_security_group_id" { value = aws_security_group.cloudflared.id }
output "v3_target_group_arn" { value = module.targets.v3_target_group_arn }
output "search_api_target_group_arn" { value = module.targets.search_api_target_group_arn }
output "v3_target_group_arn_suffix" { value = module.targets.v3_target_group_arn_suffix }
