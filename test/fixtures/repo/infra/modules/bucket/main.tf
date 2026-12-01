data "aws_caller_identity" "current" {}

resource "aws_s3_bucket" "this" {
  bucket = var.name
  tags   = var.tags
}

resource "aws_s3_bucket_versioning" "this" {
  count  = var.versioned ? 1 : 0
  bucket = aws_s3_bucket.this.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_policy" "deny" {
  bucket = aws_s3_bucket.this.id
  policy = jsonencode({ account = data.aws_caller_identity.current.account_id })
}
