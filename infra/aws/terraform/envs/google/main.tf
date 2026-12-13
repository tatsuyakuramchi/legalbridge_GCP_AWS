# Google 側（移行後も残す GCP プロジェクト）。AWS の envs/prod の後に流す（タスクロールの名前が要る）。
#   出力の audience・service_account_email を envs/prod の google_wif_audience・google_wif_service_account に入れる。

terraform {
  required_version = ">= 1.10"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.0"
    }
  }
  # state は GCS でも S3 でもよい。backend.hcl で決める（例は backend.hcl.example）
  backend "s3" {}
}

variable "project_id" {
  type    = string
  default = "legalbridge-488506"
}
variable "aws_account_id" { type = string }
variable "aws_role_names" {
  type    = list(string)
  default = ["legalbridge-v3-task", "legalbridge-search-api-task"]
}
variable "impersonate_targets" {
  description = "DRIVE_IMPERSONATE_SA と GMAIL_DELEGATION_SA に書く既存の SA"
  type        = list(string)
}

provider "google" {
  project = var.project_id
}

module "wif" {
  source              = "../../modules/google_wif"
  project_id          = var.project_id
  aws_account_id      = var.aws_account_id
  aws_role_names      = var.aws_role_names
  impersonate_targets = var.impersonate_targets
}

output "google_wif_audience" { value = module.wif.audience }
output "google_wif_service_account" { value = module.wif.service_account_email }
