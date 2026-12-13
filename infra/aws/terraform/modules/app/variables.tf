variable "name" {
  description = "名前の頭（legalbridge）"
  type        = string
}
variable "region" { type = string }
variable "vpc_id" { type = string }
variable "vpc_cidr" { type = string }
variable "subnet_ids" {
  description = "タスクを置くサブネット（非公開）"
  type        = list(string)
}
variable "alb_security_group_id" {
  description = "8080 番に届いてよい ALB の SG"
  type        = string
}
variable "v3_target_group_arn" { type = string }
variable "search_api_target_group_arn" { type = string }

variable "image_tag" {
  description = "最初に作るタスク定義のイメージのタグ。以後は GitHub Actions が新しいリビジョンを登録する（サービスはタスク定義の変化を無視する）"
  type        = string
  default     = "bootstrap"
}

variable "db" {
  description = "RDS の接続先"
  type = object({
    host                   = string
    port                   = number
    name                   = string
    master_username        = string
    master_user_secret_arn = string
  })
}

variable "v3" {
  description = "V3 のタスク"
  type = object({
    cpu           = optional(number, 2048)
    memory        = optional(number, 4096)
    desired_count = optional(number, 0) # 最初のイメージを ECR に入れるまでは 0
    # GCP 版の cloudbuild.yaml が渡している業務の設定（ADMIN_EMAILS・SLACK_MODE など）。同じ名前で渡す。
    environment = optional(map(string), {})
    # 環境変数名 → シークレットの ARN（JSON の一部なら "<ARN>:<キー>::"）。DB_PASSWORD・WEBHOOK_TOKEN など。
    secrets = optional(map(string), {})
  })
}

variable "search_api" {
  description = "search-api のタスク"
  type = object({
    cpu           = optional(number, 1024)
    memory        = optional(number, 2048)
    desired_count = optional(number, 0) # 最初のイメージを ECR に入れるまでは 0
    environment   = optional(map(string), {})
    secrets       = optional(map(string), {})
  })
}

variable "edge_environment" {
  description = "入口の確かめ方（AUTH_MODE・ALB_ARN・CF_ACCESS_*）。V3 と search-api の両方に渡す"
  type        = map(string)
}

variable "google_wif" {
  description = "Workload Identity（GOOGLE_WIF_AUDIENCE・GOOGLE_WIF_SERVICE_ACCOUNT）。空なら渡さない"
  type        = map(string)
  default     = {}
}

variable "log_retention_days" {
  type    = number
  default = 90
}

variable "extra_secret_arns" {
  description = "実行ロールに読ませるほかのシークレット（cloudflared のトークンなど）"
  type        = list(string)
  default     = []
}
