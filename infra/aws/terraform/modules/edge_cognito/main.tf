# 構成 B：Cloudflare なし。公開の ALB（WAF 付き）＋ Cognito（Google を IdP にする）。
#
#   画面・API      ：ALB が Cognito でログインさせてから ECS へ。V3 は x-amzn-oidc-data を確かめる（AUTH_MODE=alb）
#   /internal/*・/health：ログインなしで V3 へ（Slack の署名・共有シークレット・署名付きリンクで V3 が守る）
#   search-api     ：別のホスト名。機械が呼ぶ口（search_api_public_paths）だけログインの外に置ける
#
# 証明書は ACM（DNS で検証）。route53_zone_id があれば検証のレコードと A レコードも作る。
# 無ければ出力（certificate_validation_records）を DNS の管理先に手で入れる（docs/aws/terraform.md）。

variable "name" { type = string }
variable "vpc_id" { type = string }
variable "public_subnet_ids" { type = list(string) }
variable "app_hostname" {
  description = "V3 のホスト名（例：lb.example.co.jp）"
  type        = string
}
variable "search_hostname" {
  description = "search-api のホスト名（例：lb-search.example.co.jp）"
  type        = string
}
variable "route53_zone_id" {
  description = "Route 53 で DNS を持つならそのゾーン。空なら DNS は手で"
  type        = string
  default     = ""
}
variable "search_api_public_paths" {
  description = "search-api でログインの外に置く口（最大 5 つ。例：/slack/*）。決まるまで空"
  type        = list(string)
  default     = []
  validation {
    condition     = length(var.search_api_public_paths) <= 5
    error_message = "ALB のルール 1 つに書ける道は 5 つまで"
  }
}
variable "cognito_domain_prefix" {
  description = "Cognito のログイン画面のドメインの頭（全世界で一意）"
  type        = string
}
variable "google_client_id" {
  description = "Google の OAuth クライアント ID（Workspace の「内部」アプリにすると社外のアカウントは入れない）"
  type        = string
}
variable "google_client_secret" {
  description = "Google の OAuth クライアントのシークレット（state に入る。state のバケットは暗号化・非公開）"
  type        = string
  sensitive   = true
}
variable "session_timeout_seconds" {
  type    = number
  default = 43200
}
variable "idle_timeout_seconds" {
  description = "ALB の待ち時間（重い帳票の PDF を待つ）"
  type        = number
  default     = 600
}

# ---------------------------------------------------------------- SG・ALB
resource "aws_security_group" "alb" {
  name        = "${var.name}-alb"
  description = "public ALB (HTTPS)"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "https" {
  for_each          = { v4 = "0.0.0.0/0" }
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = each.value
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_ingress_rule" "http" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
}

# ALB → ECS（8080）と Cognito（トークンの交換・443）
resource "aws_vpc_security_group_egress_rule" "all" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

resource "aws_lb" "this" {
  name                       = var.name
  load_balancer_type         = "application"
  internal                   = false
  subnets                    = var.public_subnet_ids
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

# ---------------------------------------------------------------- 証明書
resource "aws_acm_certificate" "this" {
  domain_name               = var.app_hostname
  subject_alternative_names = [var.search_hostname]
  validation_method         = "DNS"
  lifecycle { create_before_destroy = true }
}

resource "aws_route53_record" "validation" {
  for_each = var.route53_zone_id == "" ? {} : {
    for o in aws_acm_certificate.this.domain_validation_options : o.domain_name => o
  }
  zone_id         = var.route53_zone_id
  name            = each.value.resource_record_name
  type            = each.value.resource_record_type
  records         = [each.value.resource_record_value]
  ttl             = 300
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "this" {
  certificate_arn         = aws_acm_certificate.this.arn
  validation_record_fqdns = var.route53_zone_id == "" ? null : [for r in aws_route53_record.validation : r.fqdn]
  timeouts { create = "2h" }
}

resource "aws_route53_record" "hosts" {
  for_each = var.route53_zone_id == "" ? toset([]) : toset([var.app_hostname, var.search_hostname])
  zone_id  = var.route53_zone_id
  name     = each.value
  type     = "A"
  alias {
    name                   = aws_lb.this.dns_name
    zone_id                = aws_lb.this.zone_id
    evaluate_target_health = false
  }
}

# ---------------------------------------------------------------- Cognito
resource "aws_cognito_user_pool" "this" {
  name = var.name
  # 自分で登録はさせない（Google でログインした人だけが作られる）
  admin_create_user_config { allow_admin_create_user_only = true }
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]
  deletion_protection      = "ACTIVE"
}

resource "aws_cognito_user_pool_domain" "this" {
  domain       = var.cognito_domain_prefix
  user_pool_id = aws_cognito_user_pool.this.id
}

resource "aws_cognito_identity_provider" "google" {
  user_pool_id  = aws_cognito_user_pool.this.id
  provider_name = "Google"
  provider_type = "Google"
  provider_details = {
    client_id        = var.google_client_id
    client_secret    = var.google_client_secret
    authorize_scopes = "openid email profile"
  }
  attribute_mapping = {
    email          = "email"
    email_verified = "email_verified"
    username       = "sub"
  }
}

resource "aws_cognito_user_pool_client" "alb" {
  name                                 = "${var.name}-alb"
  user_pool_id                         = aws_cognito_user_pool.this.id
  generate_secret                      = true
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = [aws_cognito_identity_provider.google.provider_name]
  callback_urls = [
    "https://${var.app_hostname}/oauth2/idpresponse",
    "https://${var.search_hostname}/oauth2/idpresponse",
  ]
}

locals {
  authenticate = {
    user_pool_arn       = aws_cognito_user_pool.this.arn
    user_pool_client_id = aws_cognito_user_pool_client.alb.id
    user_pool_domain    = aws_cognito_user_pool_domain.this.domain
  }
}

# ---------------------------------------------------------------- リスナー
resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = aws_acm_certificate_validation.this.certificate_arn
  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "not found"
      status_code  = "404"
    }
  }
}

# 10：V3 の /internal/*・/health はログインなし
resource "aws_lb_listener_rule" "v3_public" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10
  condition {
    host_header { values = [var.app_hostname] }
  }
  condition {
    path_pattern { values = ["/internal/*", "/health"] }
  }
  action {
    type             = "forward"
    target_group_arn = module.targets.v3_target_group_arn
  }
}

# 20：search-api の機械が呼ぶ口（決まったものだけ）
resource "aws_lb_listener_rule" "search_public" {
  count        = length(var.search_api_public_paths) > 0 ? 1 : 0
  listener_arn = aws_lb_listener.https.arn
  priority     = 20
  condition {
    host_header { values = [var.search_hostname] }
  }
  condition {
    path_pattern { values = var.search_api_public_paths }
  }
  action {
    type             = "forward"
    target_group_arn = module.targets.search_api_target_group_arn
  }
}

# 100・110：それ以外はログインしてから
resource "aws_lb_listener_rule" "login" {
  for_each = {
    v3     = { priority = 100, host = var.app_hostname, tg = module.targets.v3_target_group_arn }
    search = { priority = 110, host = var.search_hostname, tg = module.targets.search_api_target_group_arn }
  }
  listener_arn = aws_lb_listener.https.arn
  priority     = each.value.priority
  condition {
    host_header { values = [each.value.host] }
  }
  action {
    type = "authenticate-cognito"
    authenticate_cognito {
      user_pool_arn              = local.authenticate.user_pool_arn
      user_pool_client_id        = local.authenticate.user_pool_client_id
      user_pool_domain           = local.authenticate.user_pool_domain
      scope                      = "openid email profile"
      session_timeout            = var.session_timeout_seconds
      on_unauthenticated_request = "authenticate"
    }
  }
  action {
    type             = "forward"
    target_group_arn = each.value.tg
  }
}

# ---------------------------------------------------------------- WAF
resource "aws_wafv2_web_acl" "this" {
  name  = var.name
  scope = "REGIONAL"
  default_action {
    allow {}
  }

  rule {
    name     = "common"
    priority = 10
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesCommonRuleSet"
        # 資料のアップロード・帳票の本文は 8 KB を超える。本文の大きさの規則は数えるだけにする。
        rule_action_override {
          name = "SizeRestrictions_BODY"
          action_to_use {
            count {}
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name}-common"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "known-bad-inputs"
    priority = 20
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesKnownBadInputsRuleSet"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name}-bad-inputs"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "ip-reputation"
    priority = 30
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesAmazonIpReputationList"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.name}-ip-reputation"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = var.name
    sampled_requests_enabled   = true
  }
}

resource "aws_wafv2_web_acl_association" "this" {
  resource_arn = aws_lb.this.arn
  web_acl_arn  = aws_wafv2_web_acl.this.arn
}

# ---------------------------------------------------------------- 出力
output "alb_arn" { value = aws_lb.this.arn }
output "alb_arn_suffix" { value = aws_lb.this.arn_suffix }
output "alb_dns_name" { value = aws_lb.this.dns_name }
output "alb_security_group_id" { value = aws_security_group.alb.id }
output "v3_target_group_arn" { value = module.targets.v3_target_group_arn }
output "search_api_target_group_arn" { value = module.targets.search_api_target_group_arn }
output "v3_target_group_arn_suffix" { value = module.targets.v3_target_group_arn_suffix }
output "certificate_validation_records" {
  description = "DNS を手で持つときに入れる検証のレコード"
  value = [for o in aws_acm_certificate.this.domain_validation_options : {
    name = o.resource_record_name, type = o.resource_record_type, value = o.resource_record_value
  }]
}
output "cognito_domain" { value = "${aws_cognito_user_pool_domain.this.domain}.auth.${data.aws_region.current.region}.amazoncognito.com" }
output "app_environment" {
  description = "V3・search-api に渡す入口の設定"
  value       = { AUTH_MODE = "alb", ALB_ARN = aws_lb.this.arn }
}

data "aws_region" "current" {}
