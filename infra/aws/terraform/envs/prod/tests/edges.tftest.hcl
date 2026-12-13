# 実際の AWS には触れない（mock_provider）。構成 A・B のどちらでも組み上がり、
# 入口の設定（AUTH_MODE など）・シークレット・定期実行が思ったとおりに配線されるかを確かめる。
#   terraform init -backend=false && terraform test

mock_provider "aws" {
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:lb-AbCdEf" }
  }
  mock_resource "aws_db_instance" {
    defaults = {
      address           = "legalbridge.abc.ap-northeast-1.rds.amazonaws.com"
      port              = 5432
      allocated_storage = 50
      master_user_secret = [{
        secret_arn    = "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:rds!db-1234-AbCdEf"
        kms_key_id    = "k"
        secret_status = "active"
      }]
    }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:123456789012:loadbalancer/app/legalbridge/0123456789abcdef" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:123456789012:log-group:/ecs/legalbridge/migrate:*" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-northeast-1:123456789012:legalbridge-ops" }
  }
  mock_resource "aws_cloudwatch_event_connection" {
    defaults = { arn = "arn:aws:events:ap-northeast-1:123456789012:connection/legalbridge-v3-jobs/abc" }
  }
  mock_resource "aws_cloudwatch_event_api_destination" {
    defaults = { arn = "arn:aws:events:ap-northeast-1:123456789012:api-destination/legalbridge/abc" }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = { arn = "arn:aws:wafv2:ap-northeast-1:123456789012:regional/webacl/legalbridge/abc" }
  }
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:ap-northeast-1:123456789012:certificate/abc" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/legalbridge-x" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:123456789012:listener/app/legalbridge/0123456789abcdef/0123456789abcdef" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = {
      arn        = "arn:aws:elasticloadbalancing:ap-northeast-1:123456789012:targetgroup/legalbridge-v3/0123456789abcdef"
      arn_suffix = "targetgroup/legalbridge-v3/0123456789abcdef"
    }
  }
  mock_resource "aws_cognito_user_pool" {
    defaults = { arn = "arn:aws:cognito-idp:ap-northeast-1:123456789012:userpool/ap-northeast-1_abc" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:ap-northeast-1:123456789012:cluster/legalbridge" }
  }
  mock_resource "aws_service_discovery_http_namespace" {
    defaults = { arn = "arn:aws:servicediscovery:ap-northeast-1:123456789012:namespace/ns-abc" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:ap-northeast-1:123456789012:task-definition/legalbridge-x:1" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:ap-northeast-1:123456789012:repository/legalbridge-x", repository_url = "123456789012.dkr.ecr.ap-northeast-1.amazonaws.com/legalbridge-x" }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
  mock_data "aws_secretsmanager_secret_version" {
    defaults = { secret_string = "test-token" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}

variables {
  app_hostname      = "lb.example.co.jp"
  search_hostname   = "lb-search.example.co.jp"
  github_repository = "example/legalbridge"
  v3_environment    = { ADMIN_EMAILS = "a@example.co.jp", SLACK_MODE = "off" }
  notify_emails     = ["ops@example.co.jp"]
}

run "cognito" {
  command = apply
  variables {
    edge_mode             = "cognito"
    cognito_domain_prefix = "legalbridge-test"
    google_client_id      = "id"
    google_client_secret  = "secret"
    jobs_enabled          = true
    google_wif_audience   = "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/ecs"
  }

  assert {
    condition     = length(module.edge_cognito) == 1 && length(module.edge_cloudflare) == 0 && length(module.cloudflared) == 0
    error_message = "構成 B では Cognito の入口だけを作る"
  }
  assert {
    condition = alltrue([
      for e in jsondecode(module.app.v3_container_definitions)[0].environment :
      e.value == "alb" if e.name == "AUTH_MODE"
    ])
    error_message = "V3 に AUTH_MODE=alb が渡っていない"
  }
  assert {
    condition     = contains([for e in jsondecode(module.app.v3_container_definitions)[0].environment : e.name], "ALB_ARN")
    error_message = "V3 に ALB_ARN が渡っていない"
  }
  assert {
    condition     = contains([for e in jsondecode(module.app.v3_container_definitions)[0].environment : e.name], "GOOGLE_WIF_AUDIENCE")
    error_message = "Workload Identity の設定が渡っていない"
  }
  assert {
    condition     = contains([for e in jsondecode(module.app.v3_container_definitions)[0].environment : "${e.name}=${e.value}"], "ADMIN_EMAILS=a@example.co.jp")
    error_message = "業務の設定が渡っていない"
  }
  assert {
    condition     = length(module.jobs.rule_names) == 7
    error_message = "定期実行は 7 本"
  }
}

run "cloudflare" {
  command = apply
  variables {
    edge_mode             = "cloudflare"
    cf_access_team_domain = "example.cloudflareaccess.com"
    cf_access_aud         = "aud-tag"
  }

  assert {
    condition     = length(module.edge_cognito) == 0 && length(module.edge_cloudflare) == 1 && length(module.cloudflared) == 1
    error_message = "構成 A では内部 ALB と cloudflared を作る"
  }
  assert {
    condition     = contains([for e in jsondecode(module.app.v3_container_definitions)[0].environment : "${e.name}=${e.value}"], "AUTH_MODE=cloudflare")
    error_message = "V3 に AUTH_MODE=cloudflare が渡っていない"
  }
  assert {
    condition     = !contains([for e in jsondecode(module.app.v3_container_definitions)[0].environment : e.name], "GOOGLE_WIF_AUDIENCE")
    error_message = "Workload Identity が空なら渡さない"
  }
  assert {
    condition     = contains(keys(module.secrets.arns), "legalbridge-cloudflared-tunnel-token")
    error_message = "トンネルのトークンの箱を作る"
  }
  assert {
    condition     = length(module.jobs.rule_names) == 0
    error_message = "jobs_enabled=false なら定期実行を作らない"
  }
}
