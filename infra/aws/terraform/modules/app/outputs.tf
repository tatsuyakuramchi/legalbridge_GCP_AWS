output "cluster_name" { value = aws_ecs_cluster.this.name }
output "cluster_arn" { value = aws_ecs_cluster.this.arn }
output "ecr_repository_urls" { value = { for k, r in aws_ecr_repository.this : k => r.repository_url } }
output "ecr_repository_arns" { value = [for r in aws_ecr_repository.this : r.arn] }
output "execution_role_arn" { value = aws_iam_role.execution.arn }
output "execution_role_name" { value = aws_iam_role.execution.name }
output "task_role_arns" { value = { for k, r in aws_iam_role.task : k => r.arn } }
output "task_role_names" { value = { for k, r in aws_iam_role.task : k => r.name } }
output "tasks_security_group_id" { value = aws_security_group.tasks.id }
output "migrate_security_group_id" { value = aws_security_group.migrate.id }
output "migrate_task_family" { value = aws_ecs_task_definition.migrate.family }
output "migrate_log_group_arn" { value = aws_cloudwatch_log_group.this["migrate"].arn }
output "service_names" {
  value = { v3 = aws_ecs_service.v3.name, search_api = aws_ecs_service.search_api.name }
}
output "task_families" {
  value = { v3 = aws_ecs_task_definition.v3.family, search_api = aws_ecs_task_definition.search_api.family, migrate = aws_ecs_task_definition.migrate.family }
}
output "v3_container_definitions" {
  description = "試験用（envs/prod/tests）"
  value       = aws_ecs_task_definition.v3.container_definitions
}
