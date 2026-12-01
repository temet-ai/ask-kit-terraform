output "arn" {
  description = "Bucket ARN."
  value       = aws_s3_bucket.this.arn
}

output "audit_secret" {
  value     = var.api_token
  sensitive = true
}
