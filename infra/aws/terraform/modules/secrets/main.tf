# Secrets Manager の箱だけを作る。値はコードにも state にも入れない（コンソールか CLI で手で入れる）。
#   aws secretsmanager put-secret-value --secret-id <名前> --secret-string '<値>'
# GCP 版の Secret Manager と同じ名前にしておくと、移すときに迷わない。

variable "names" {
  description = "作るシークレットの名前（例：legalbridge-v3-webhook-token）"
  type        = set(string)
}
variable "recovery_window_days" {
  type    = number
  default = 7
}

resource "aws_secretsmanager_secret" "this" {
  for_each                = var.names
  name                    = each.value
  recovery_window_in_days = var.recovery_window_days
}

output "arns" {
  description = "名前 → ARN"
  value       = { for k, s in aws_secretsmanager_secret.this : k => s.arn }
}
