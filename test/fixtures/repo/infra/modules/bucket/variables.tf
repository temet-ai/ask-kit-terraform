variable "name" {
  description = "Bucket name, from the naming module."
  type        = string
}

variable "versioned" {
  type    = bool
  default = true
}

variable "api_token" {
  description = <<-EOT
    Token for the audit sink. } not a block end
  EOT
  type        = string
  default     = "tok-abc123-secret"
  sensitive   = true
}

variable "tags" {
  type = map(string)
  default = {
    team = "acme"
  }
}
