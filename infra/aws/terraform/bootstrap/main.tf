# 最初に 1 回だけ：Terraform の state を置く S3 のバケット（版を残す・暗号化・非公開）。
# このディレクトリの state は手元に残る（バケットを作る前なので）。作ったら envs/prod の backend.hcl に名前を書く。
#   terraform init && terraform apply -var state_bucket=<一意の名前>

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "region" {
  type    = string
  default = "ap-northeast-1"
}
variable "state_bucket" {
  description = "state のバケット名（全世界で一意）"
  type        = string
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { System = "legalbridge", ManagedBy = "terraform", Stack = "bootstrap" }
  }
}

resource "aws_s3_bucket" "state" {
  bucket = var.state_bucket
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id
  rule { object_ownership = "BucketOwnerEnforced" }
}

output "state_bucket" { value = aws_s3_bucket.state.bucket }
