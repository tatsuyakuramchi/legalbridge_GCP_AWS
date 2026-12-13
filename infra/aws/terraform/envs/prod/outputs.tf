output "ecr_repository_urls" { value = module.app.ecr_repository_urls }
output "ecs_cluster" { value = module.app.cluster_name }
output "ecs_services" { value = module.app.service_names }
output "task_families" { value = module.app.task_families }
output "deploy_role_arn" { value = module.github_oidc.deploy_role_arn }

# GitHub Actions の DB 移行（infra/aws/run-migrate-task.sh）に渡す
output "migrate_task" {
  value = {
    cluster         = module.app.cluster_name
    task_definition = module.app.migrate_task_family
    subnets         = join(",", module.network.app_subnet_ids)
    security_groups = module.app.migrate_security_group_id
  }
}

# Google 側（envs/google）に渡す
output "task_role_names" { value = module.app.task_role_names }

# 予備系（infra/local の .env：SSM_TARGET・RDS_HOST）と初回の移し替え
output "ssm_target" { value = module.bastion.instance_id }
output "rds_endpoint" { value = module.database.endpoint }
output "rds_master_user_secret_arn" { value = module.database.master_user_secret_arn }

output "alb_dns_name" {
  value = one(concat(module.edge_cognito[*].alb_dns_name, module.edge_cloudflare[*].alb_dns_name))
}
output "certificate_validation_records" {
  description = "構成 B で DNS を手で持つとき"
  value       = one(module.edge_cognito[*].certificate_validation_records)
}
output "cognito_domain" { value = one(module.edge_cognito[*].cognito_domain) }
output "nat_public_ips" {
  description = "外へ出るときの IP（Backlog・CloudSign の許可リストなどに）"
  value       = module.network.nat_public_ips
}
output "secret_arns" { value = module.secrets.arns }
output "archive_bucket" { value = module.storage.bucket }
