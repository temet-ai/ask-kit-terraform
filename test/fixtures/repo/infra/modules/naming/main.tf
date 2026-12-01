variable "org" {
  type    = string
  default = "acme"
}

locals {
  prefix = "${var.org}-data"
}

output "prefix" {
  value = local.prefix
}
