# GitHub Actions が鍵なしで AWS を使うためのロール（OIDC）。GitHub の環境 production で動くジョブ
# （.github/workflows/deploy-aws.yml）だけに許す。環境の側で「main だけ」「承認者」を決める
# （docs/aws/terraform.md「GitHub Actions のデプロイ」）。
# できること：ECR へイメージを入れる・タスク定義を登録してサービスを更新する・DB 移行のタスクを走らせて
# ログを読む。それ以外（IAM・ネットワーク・RDS の変更）はできない（Terraform は人が流す）。

variable "name" { type = string }
variable "github_repository" {
  description = "owner/repo"
  type        = string
}
variable "allowed_refs" {
  description = "引き受けを許す sub の後ろ（environment:<名前> か ref:refs/heads/<枝>）"
  type        = list(string)
  default     = ["environment:production"]
}
variable "create_oidc_provider" {
  description = "アカウントに GitHub の OIDC プロバイダがまだ無ければ true"
  type        = bool
  default     = true
}
variable "ecr_repository_arns" { type = list(string) }
variable "cluster_arn" { type = string }
variable "pass_role_arns" { type = list(string) }
variable "log_group_arns" { type = list(string) }

data "aws_caller_identity" "current" {}

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.create_oidc_provider ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

locals {
  provider_arn = var.create_oidc_provider ? aws_iam_openid_connect_provider.github[0].arn : "arn:aws:iam::${data.aws_caller_identity.current.account_id}:oidc-provider/token.actions.githubusercontent.com"
}

resource "aws_iam_role" "deploy" {
  name = "${var.name}-github-deploy"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.provider_arn }
      Condition = {
        StringEquals = { "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" }
        StringLike   = { "token.actions.githubusercontent.com:sub" = [for r in var.allowed_refs : "repo:${var.github_repository}:${r}"] }
      }
    }]
  })
}

resource "aws_iam_role_policy" "deploy" {
  name = "deploy"
  role = aws_iam_role.deploy.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload",
          "ecr:GetDownloadUrlForLayer", "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart",
          "ecr:DescribeImages",
        ]
        Resource = var.ecr_repository_arns
      },
      # タスク定義の登録・読み取りは ARN で絞れない
      { Effect = "Allow", Action = ["ecs:RegisterTaskDefinition", "ecs:DescribeTaskDefinition"], Resource = "*" },
      {
        Effect    = "Allow"
        Action    = ["ecs:UpdateService", "ecs:DescribeServices", "ecs:RunTask", "ecs:DescribeTasks"]
        Resource  = "*"
        Condition = { ArnEquals = { "ecs:cluster" = var.cluster_arn } }
      },
      { Effect = "Allow", Action = "iam:PassRole", Resource = var.pass_role_arns },
      { Effect = "Allow", Action = "logs:GetLogEvents", Resource = [for g in var.log_group_arns : "${trimsuffix(g, ":*")}:*"] },
    ]
  })
}

output "deploy_role_arn" { value = aws_iam_role.deploy.arn }
