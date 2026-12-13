variable "region" {
  type    = string
  default = "ap-northeast-1"
}
variable "azs" {
  type    = list(string)
  default = ["ap-northeast-1a", "ap-northeast-1c"]
}
variable "name" {
  type    = string
  default = "legalbridge"
}

# ---------------------------------------------------------------- 入口（構成 A・B）
variable "edge_mode" {
  description = "cognito（構成 B：Cloudflare なし）か cloudflare（構成 A：Cloudflare Tunnel + Access）"
  type        = string
  validation {
    condition     = contains(["cognito", "cloudflare"], var.edge_mode)
    error_message = "edge_mode は cognito か cloudflare"
  }
}
variable "app_hostname" { type = string }
variable "search_hostname" { type = string }

# 構成 B
variable "route53_zone_id" {
  type    = string
  default = ""
}
variable "cognito_domain_prefix" {
  type    = string
  default = ""
}
variable "google_client_id" {
  type    = string
  default = ""
}
variable "google_client_secret" {
  description = "tfvars に書かず、TF_VAR_google_client_secret で渡す"
  type        = string
  default     = ""
  sensitive   = true
}
variable "search_api_public_paths" {
  type    = list(string)
  default = []
}

# 構成 A
variable "cf_access_team_domain" {
  type    = string
  default = ""
}
variable "cf_access_aud" {
  type    = string
  default = ""
}
variable "cloudflared_image" {
  type    = string
  default = "cloudflare/cloudflared:latest"
}

# ---------------------------------------------------------------- DB
variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}
variable "db_multi_az" {
  type    = bool
  default = false
}
variable "db_engine_version" {
  type    = string
  default = "17"
}

# ---------------------------------------------------------------- アプリ
variable "image_tag" {
  type    = string
  default = "bootstrap"
}
variable "v3_desired_count" {
  description = "最初のイメージを ECR に入れるまでは 0"
  type        = number
  default     = 0
}
variable "search_api_desired_count" {
  type    = number
  default = 0
}
variable "v3_environment" {
  description = "V3 の業務の設定（GCP 版の cloudbuild.yaml の _ADMIN_EMAILS などと同じ名前・同じ値）"
  type        = map(string)
  default     = {}
}
variable "search_api_environment" {
  description = "search-api の設定（DB_USER・LB_APP_ADMIN_EMAILS・BACKLOG_* など）"
  type        = map(string)
  default     = {}
}
variable "v3_secret_names" {
  description = "V3 の環境変数名 → Secrets Manager の名前（箱はここで作り、値は手で入れる）"
  type        = map(string)
  default = {
    DB_PASSWORD   = "legalbridge-v3-runtime-db-password"
    WEBHOOK_TOKEN = "legalbridge-v3-webhook-token"
  }
}
variable "search_api_secret_names" {
  type = map(string)
  default = {
    DB_PASSWORD      = "legalbridge-search-api-db-password"
    V3_WEBHOOK_TOKEN = "legalbridge-v3-webhook-token"
  }
}

# Workload Identity（envs/google の出力）。空なら渡さない（Google の連携は動かない）
variable "google_wif_audience" {
  type    = string
  default = ""
}
variable "google_wif_service_account" {
  type    = string
  default = ""
}

# ---------------------------------------------------------------- 定期実行・監視・CI
variable "jobs_enabled" {
  description = "WEBHOOK_TOKEN の値を入れてから true にする"
  type        = bool
  default     = false
}
variable "jobs" {
  description = "GCP 版の Cloud Scheduler と同じジョブ。EventBridge の式は UTC（日本時間 − 9 時間）"
  type        = map(string)
  default = {
    "daily"            = "cron(0 0 ? * MON-FRI *)" # 平日 9:00 JST
    "delivery-alert"   = "cron(0 0 * * ? *)"       # 毎日 9:00 JST
    "order-alert"      = "cron(50 23 * * ? *)"     # 毎日 8:50 JST
    "sale-ledger-sync" = "cron(10 23 * * ? *)"     # 毎日 8:10 JST
    "mail-intake"      = "rate(30 minutes)"
    "backlog-pull"     = "rate(5 minutes)"
    "flow-notice"      = "rate(15 minutes)"
  }
}
variable "notify_emails" {
  type    = list(string)
  default = []
}
variable "github_repository" {
  description = "owner/repo（GitHub Actions からのデプロイを許す）"
  type        = string
}
variable "create_github_oidc_provider" {
  type    = bool
  default = true
}
