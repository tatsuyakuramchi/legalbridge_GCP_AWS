# 定期実行（GCP 版の Cloud Scheduler の代わり）。EventBridge のルール（UTC の cron）→ API 送信先で
# https://<V3>/internal/jobs/<名前> を POST する。守りは共有シークレット（x-lb-webhook-token）。
#
# 共有シークレットの値は Secrets Manager から読み、EventBridge の接続に渡す（接続の中では AWS が
# Secrets Manager に持つ。state にも値が入るので、state のバケットは暗号化・非公開にする）。
# 値を入れる前は enabled = false にしておく（読めずに apply が止まるため）。

variable "name" { type = string }
variable "enabled" {
  type    = bool
  default = false
}
variable "base_url" {
  description = "V3 の公開 URL（https://lb.example.co.jp）"
  type        = string
}
variable "webhook_token_secret_arn" { type = string }
variable "jobs" {
  description = "名前 → EventBridge の schedule_expression（UTC）。名前は GCP 版と同じ（/internal/jobs/<名前>）"
  type        = map(string)
}

data "aws_secretsmanager_secret_version" "token" {
  count     = var.enabled ? 1 : 0
  secret_id = var.webhook_token_secret_arn
}

resource "aws_cloudwatch_event_connection" "v3" {
  count              = var.enabled ? 1 : 0
  name               = "${var.name}-v3-jobs"
  authorization_type = "API_KEY"
  auth_parameters {
    api_key {
      key   = "x-lb-webhook-token"
      value = data.aws_secretsmanager_secret_version.token[0].secret_string
    }
  }
}

resource "aws_cloudwatch_event_api_destination" "job" {
  for_each                         = var.enabled ? var.jobs : {}
  name                             = "${var.name}-${each.key}"
  connection_arn                   = aws_cloudwatch_event_connection.v3[0].arn
  invocation_endpoint              = "${trimsuffix(var.base_url, "/")}/internal/jobs/${each.key}"
  http_method                      = "POST"
  invocation_rate_limit_per_second = 1
}

resource "aws_cloudwatch_event_rule" "job" {
  for_each            = var.enabled ? var.jobs : {}
  name                = "${var.name}-${each.key}"
  description         = "LegalBridge V3 /internal/jobs/${each.key}"
  schedule_expression = each.value
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "invoke" {
  count              = var.enabled ? 1 : 0
  name               = "${var.name}-jobs-invoke"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

resource "aws_iam_role_policy" "invoke" {
  count = var.enabled ? 1 : 0
  name  = "invoke-api-destinations"
  role  = aws_iam_role.invoke[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "events:InvokeApiDestination"
      Resource = [for d in aws_cloudwatch_event_api_destination.job : d.arn]
    }]
  })
}

resource "aws_cloudwatch_event_target" "job" {
  for_each  = var.enabled ? var.jobs : {}
  rule      = aws_cloudwatch_event_rule.job[each.key].name
  target_id = "v3"
  arn       = aws_cloudwatch_event_api_destination.job[each.key].arn
  role_arn  = aws_iam_role.invoke[0].arn
  input     = "{}"
  http_target {
    header_parameters = { "Content-Type" = "application/json" }
  }
  retry_policy {
    maximum_retry_attempts       = 2
    maximum_event_age_in_seconds = 600
  }
}

output "rule_names" { value = [for r in aws_cloudwatch_event_rule.job : r.name] }
