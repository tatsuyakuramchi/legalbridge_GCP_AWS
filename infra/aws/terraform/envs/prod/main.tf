# LegalBridge（V3・search-api）の AWS 本番。入口は edge_mode で 2 つから選ぶ（docs/aws/terraform.md）。
#   cognito    構成 B：公開 ALB（WAF）＋ Cognito（Google）
#   cloudflare 構成 A：内部 ALB ＋ Cloudflare Tunnel（cloudflared）＋ Cloudflare Access

locals {
  cognito    = var.edge_mode == "cognito"
  cloudflare = var.edge_mode == "cloudflare"

  secret_names = toset(concat(
    values(var.v3_secret_names), values(var.search_api_secret_names),
    local.cloudflare ? ["legalbridge-cloudflared-tunnel-token"] : []
  ))
}

module "network" {
  source = "../../modules/network"
  name   = var.name
  azs    = var.azs
}

module "secrets" {
  source = "../../modules/secrets"
  names  = local.secret_names
}

# ---------------------------------------------------------------- 入口
module "edge_cognito" {
  source                  = "../../modules/edge_cognito"
  count                   = local.cognito ? 1 : 0
  name                    = var.name
  vpc_id                  = module.network.vpc_id
  public_subnet_ids       = module.network.public_subnet_ids
  app_hostname            = var.app_hostname
  search_hostname         = var.search_hostname
  route53_zone_id         = var.route53_zone_id
  search_api_public_paths = var.search_api_public_paths
  cognito_domain_prefix   = var.cognito_domain_prefix
  google_client_id        = var.google_client_id
  google_client_secret    = var.google_client_secret
}

module "edge_cloudflare" {
  source          = "../../modules/edge_cloudflare"
  count           = local.cloudflare ? 1 : 0
  name            = var.name
  vpc_id          = module.network.vpc_id
  app_subnet_ids  = module.network.app_subnet_ids
  app_hostname    = var.app_hostname
  search_hostname = var.search_hostname
}

locals {
  alb_arn                     = one(concat(module.edge_cognito[*].alb_arn, module.edge_cloudflare[*].alb_arn))
  alb_arn_suffix              = one(concat(module.edge_cognito[*].alb_arn_suffix, module.edge_cloudflare[*].alb_arn_suffix))
  alb_security_group_id       = one(concat(module.edge_cognito[*].alb_security_group_id, module.edge_cloudflare[*].alb_security_group_id))
  v3_target_group_arn         = one(concat(module.edge_cognito[*].v3_target_group_arn, module.edge_cloudflare[*].v3_target_group_arn))
  v3_target_group_arn_suffix  = one(concat(module.edge_cognito[*].v3_target_group_arn_suffix, module.edge_cloudflare[*].v3_target_group_arn_suffix))
  search_api_target_group_arn = one(concat(module.edge_cognito[*].search_api_target_group_arn, module.edge_cloudflare[*].search_api_target_group_arn))

  edge_environment = local.cognito ? tomap({
    AUTH_MODE = "alb"
    ALB_ARN   = local.alb_arn
    }) : tomap({
    AUTH_MODE             = "cloudflare"
    CF_ACCESS_TEAM_DOMAIN = var.cf_access_team_domain
    CF_ACCESS_AUD         = var.cf_access_aud
  })

  google_wif = var.google_wif_audience == "" ? {} : {
    GOOGLE_WIF_AUDIENCE        = var.google_wif_audience
    GOOGLE_WIF_SERVICE_ACCOUNT = var.google_wif_service_account
  }
}

# ---------------------------------------------------------------- DB
module "database" {
  source         = "../../modules/database"
  name           = var.name
  vpc_id         = module.network.vpc_id
  subnet_ids     = module.network.db_subnet_ids
  engine_version = var.db_engine_version
  instance_class = var.db_instance_class
  multi_az       = var.db_multi_az
  allowed_security_group_ids = {
    tasks   = module.app.tasks_security_group_id
    migrate = module.app.migrate_security_group_id
    bastion = module.bastion.security_group_id
  }
}

# ---------------------------------------------------------------- アプリ
module "app" {
  source                      = "../../modules/app"
  name                        = var.name
  region                      = var.region
  vpc_id                      = module.network.vpc_id
  vpc_cidr                    = module.network.vpc_cidr
  subnet_ids                  = module.network.app_subnet_ids
  alb_security_group_id       = local.alb_security_group_id
  v3_target_group_arn         = local.v3_target_group_arn
  search_api_target_group_arn = local.search_api_target_group_arn
  image_tag                   = var.image_tag
  edge_environment            = local.edge_environment
  google_wif                  = local.google_wif
  extra_secret_arns           = local.cloudflare ? [module.secrets.arns["legalbridge-cloudflared-tunnel-token"]] : []

  db = {
    host                   = module.database.endpoint
    port                   = module.database.port
    name                   = module.database.database_name
    master_username        = "postgres_admin"
    master_user_secret_arn = module.database.master_user_secret_arn
  }

  v3 = {
    desired_count = var.v3_desired_count
    environment   = var.v3_environment
    secrets       = { for env, secret in var.v3_secret_names : env => module.secrets.arns[secret] }
  }
  search_api = {
    desired_count = var.search_api_desired_count
    environment   = var.search_api_environment
    secrets       = { for env, secret in var.search_api_secret_names : env => module.secrets.arns[secret] }
  }

  # ターゲットグループがリスナーにつながってからサービスを作る
  depends_on = [module.edge_cognito, module.edge_cloudflare]
}

module "cloudflared" {
  source                  = "../../modules/cloudflared"
  count                   = local.cloudflare ? 1 : 0
  name                    = var.name
  region                  = var.region
  cluster_arn             = module.app.cluster_arn
  subnet_ids              = module.network.app_subnet_ids
  security_group_id       = module.edge_cloudflare[0].cloudflared_security_group_id
  execution_role_arn      = module.app.execution_role_arn
  tunnel_token_secret_arn = module.secrets.arns["legalbridge-cloudflared-tunnel-token"]
  image                   = var.cloudflared_image
}

module "storage" {
  source = "../../modules/storage"
  name   = var.name
}

module "bastion" {
  source    = "../../modules/bastion"
  name      = var.name
  vpc_id    = module.network.vpc_id
  subnet_id = module.network.app_subnet_ids[0]
}

# ---------------------------------------------------------------- 定期実行・監視・CI
module "jobs" {
  source                   = "../../modules/jobs"
  name                     = var.name
  enabled                  = var.jobs_enabled
  base_url                 = "https://${var.app_hostname}"
  webhook_token_secret_arn = module.secrets.arns[var.v3_secret_names["WEBHOOK_TOKEN"]]
  jobs                     = var.jobs
}

module "monitoring" {
  source                     = "../../modules/monitoring"
  name                       = var.name
  notify_emails              = var.notify_emails
  alb_arn_suffix             = local.alb_arn_suffix
  v3_target_group_arn_suffix = local.v3_target_group_arn_suffix
  db_identifier              = module.database.identifier
  db_allocated_storage_gb    = module.database.allocated_storage
}

module "github_oidc" {
  source               = "../../modules/github_oidc"
  name                 = var.name
  github_repository    = var.github_repository
  create_oidc_provider = var.create_github_oidc_provider
  ecr_repository_arns  = module.app.ecr_repository_arns
  cluster_arn          = module.app.cluster_arn
  pass_role_arns       = concat([module.app.execution_role_arn], values(module.app.task_role_arns))
  log_group_arns       = [module.app.migrate_log_group_arn]
}
