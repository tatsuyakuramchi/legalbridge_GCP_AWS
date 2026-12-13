# 保管用の S3：GCP の最終バックアップ（Cloud SQL の丸ごとの写し・Drive の目録など）と、切替のときの
# initial-load の写し（infra/aws/initial-load.sh の OUT）を置く。版を残し、暗号化し、外には出さない。
# 30 日たったものは安い保管（Glacier Instant Retrieval）へ移す。

variable "name" { type = string }
variable "archive_after_days" {
  type    = number
  default = 30
}

data "aws_caller_identity" "current" {}

resource "aws_s3_bucket" "archive" {
  bucket = "${var.name}-archive-${data.aws_caller_identity.current.account_id}"
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_versioning" "archive" {
  bucket = aws_s3_bucket.archive.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_public_access_block" "archive" {
  bucket                  = aws_s3_bucket.archive.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule { object_ownership = "BucketOwnerEnforced" }
}

resource "aws_s3_bucket_lifecycle_configuration" "archive" {
  bucket = aws_s3_bucket.archive.id
  rule {
    id     = "archive"
    status = "Enabled"
    filter {}
    transition {
      days          = var.archive_after_days
      storage_class = "GLACIER_IR"
    }
    noncurrent_version_expiration { noncurrent_days = 365 }
  }
}

output "bucket" { value = aws_s3_bucket.archive.bucket }
