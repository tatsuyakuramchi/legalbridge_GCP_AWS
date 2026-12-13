terraform {
  # use_lockfile（S3 だけでロック）に 1.10 以上が要る
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  # 値は backend.hcl（backend.hcl.example を写す）。terraform init -backend-config=backend.hcl
  backend "s3" {}
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { System = "legalbridge", ManagedBy = "terraform", Edge = var.edge_mode }
  }
}
