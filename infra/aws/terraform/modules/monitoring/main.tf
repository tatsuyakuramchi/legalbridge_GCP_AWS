# GCP 版の保守体制説明書 §5 のアラーム 5 本を、同じ名前で CloudWatch に作る。通知はメール（SNS）。
#   LB-PROD-CloudRun-5xx        V3 の 5xx が 1 分に 3 回を超えた
#   LB-PROD-CloudRun-Latency    V3 の応答の p95 が 5 秒を超えたまま 5 分
#   LB-PROD-CloudRun-Revision   V3 の健康なタスクが 0 のまま 5 分（/health が通らない）
#   LB-PROD-CloudSQL-Connection RDS への接続が 0 のまま 5 分（止まっている・届かない）
#   LB-PROD-CloudSQL-Storage    RDS の空きが 20% を切ったまま 15 分

variable "name" { type = string }
variable "notify_emails" {
  description = "通知先のメール（購読の確認メールが届くので、受けた人が承認する）"
  type        = list(string)
}
variable "alb_arn_suffix" { type = string }
variable "v3_target_group_arn_suffix" { type = string }
variable "db_identifier" { type = string }
variable "db_allocated_storage_gb" { type = number }

resource "aws_sns_topic" "ops" {
  name = "${var.name}-ops"
}

resource "aws_sns_topic_subscription" "email" {
  for_each  = toset(var.notify_emails)
  topic_arn = aws_sns_topic.ops.arn
  protocol  = "email"
  endpoint  = each.value
}

locals {
  alb_dims = { LoadBalancer = var.alb_arn_suffix, TargetGroup = var.v3_target_group_arn_suffix }
  actions  = [aws_sns_topic.ops.arn]
}

resource "aws_cloudwatch_metric_alarm" "v3_5xx" {
  alarm_name          = "LB-PROD-CloudRun-5xx"
  alarm_description   = "V3 の 5xx が 1 分に 3 回を超えた（GCP 版と同じ名前）"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = local.alb_dims
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 3
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

resource "aws_cloudwatch_metric_alarm" "v3_latency" {
  alarm_name          = "LB-PROD-CloudRun-Latency"
  alarm_description   = "V3 の応答の p95 が 5 秒を超えたまま 5 分"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  dimensions          = local.alb_dims
  extended_statistic  = "p95"
  period              = 60
  evaluation_periods  = 5
  threshold           = 5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

resource "aws_cloudwatch_metric_alarm" "v3_healthy" {
  alarm_name          = "LB-PROD-CloudRun-Revision"
  alarm_description   = "V3 の健康なタスクが 0 のまま 5 分（/health が通らない）"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  dimensions          = local.alb_dims
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

resource "aws_cloudwatch_metric_alarm" "db_connection" {
  alarm_name          = "LB-PROD-CloudSQL-Connection"
  alarm_description   = "RDS への接続が 0 のまま 5 分（止まっている・届かない）"
  namespace           = "AWS/RDS"
  metric_name         = "DatabaseConnections"
  dimensions          = { DBInstanceIdentifier = var.db_identifier }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

resource "aws_cloudwatch_metric_alarm" "db_storage" {
  alarm_name          = "LB-PROD-CloudSQL-Storage"
  alarm_description   = "RDS の空きが 20% を切ったまま 15 分（自動拡張の上限に近い）"
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  dimensions          = { DBInstanceIdentifier = var.db_identifier }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 3
  threshold           = var.db_allocated_storage_gb * 1024 * 1024 * 1024 * 0.2
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.actions
  ok_actions          = local.actions
}

output "sns_topic_arn" { value = aws_sns_topic.ops.arn }
