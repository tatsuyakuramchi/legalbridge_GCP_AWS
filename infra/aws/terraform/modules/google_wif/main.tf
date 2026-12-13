# Google 側の Workload Identity 連携（移行後も残す GCP プロジェクトに作る）。SA の鍵は作らない。
#
#   AWS の ECS タスクロール（V3・search-api）
#     → Google STS（このプール・AWS プロバイダ）
#     → GOOGLE_WIF_SERVICE_ACCOUNT（ここで作る SA）になりすます
#     → さらに既存の SA になりすます：Drive・Sheets は DRIVE_IMPERSONATE_SA、Gmail は GMAIL_DELEGATION_SA の signJwt
#
# アプリ側は apps/legalbridge-v3/src/server/integrations/aws-wif.ts（search-api は src/lib/aws/aws-wif.ts）。

variable "project_id" { type = string }
variable "pool_id" {
  type    = string
  default = "legalbridge-aws"
}
variable "provider_id" {
  type    = string
  default = "ecs"
}
variable "aws_account_id" { type = string }
variable "aws_role_names" {
  description = "Google を使ってよい ECS のタスクロールの名前（V3・search-api）"
  type        = list(string)
}
variable "service_account_id" {
  description = "AWS から最初になりすます SA（GOOGLE_WIF_SERVICE_ACCOUNT）"
  type        = string
  default     = "legalbridge-aws"
}
variable "impersonate_targets" {
  description = "さらになりすます既存の SA（DRIVE_IMPERSONATE_SA・GMAIL_DELEGATION_SA）のメール"
  type        = list(string)
}

data "google_project" "this" {
  project_id = var.project_id
}

resource "google_iam_workload_identity_pool" "aws" {
  project                   = var.project_id
  workload_identity_pool_id = var.pool_id
  display_name              = "LegalBridge on AWS"
  description               = "ECS task roles of LegalBridge (V3, search-api)"
}

resource "google_iam_workload_identity_pool_provider" "aws" {
  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.aws.workload_identity_pool_id
  workload_identity_pool_provider_id = var.provider_id
  display_name                       = "AWS ECS"
  aws {
    account_id = var.aws_account_id
  }
  # 引き受けたロールの ARN を属性にする（arn:aws:sts::<アカウント>:assumed-role/<ロール>）
  attribute_mapping = {
    "google.subject"     = "assertion.arn"
    "attribute.aws_role" = "assertion.arn.contains('assumed-role') ? assertion.arn.extract('{account_arn}assumed-role/') + 'assumed-role/' + assertion.arn.extract('assumed-role/{role_name}/') : assertion.arn"
  }
  # このアカウントのこのロールだけ
  attribute_condition = join(" || ", [for r in var.aws_role_names :
    "attribute.aws_role == 'arn:aws:sts::${var.aws_account_id}:assumed-role/${r}'"
  ])
}

resource "google_service_account" "aws" {
  project      = var.project_id
  account_id   = var.service_account_id
  display_name = "LegalBridge on AWS (Workload Identity)"
}

# AWS のロールが、この SA になりすましてよい
resource "google_service_account_iam_member" "wif_user" {
  for_each           = toset(var.aws_role_names)
  service_account_id = google_service_account.aws.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.aws.name}/attribute.aws_role/arn:aws:sts::${var.aws_account_id}:assumed-role/${each.value}"
}

# この SA が、既存の SA になりすます・署名を頼む（Drive・Gmail）
resource "google_service_account_iam_member" "token_creator" {
  for_each           = toset(var.impersonate_targets)
  service_account_id = "projects/${var.project_id}/serviceAccounts/${each.value}"
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.aws.email}"
}

output "audience" {
  description = "GOOGLE_WIF_AUDIENCE"
  value       = "//iam.googleapis.com/projects/${data.google_project.this.number}/locations/global/workloadIdentityPools/${google_iam_workload_identity_pool.aws.workload_identity_pool_id}/providers/${google_iam_workload_identity_pool_provider.aws.workload_identity_pool_provider_id}"
}
output "service_account_email" {
  description = "GOOGLE_WIF_SERVICE_ACCOUNT"
  value       = google_service_account.aws.email
}
