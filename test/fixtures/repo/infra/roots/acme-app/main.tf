variable "env" {
  description = "Environment name."
  type        = string
}

variable "region" {
  type    = string
  default = "eu-west-2"
}

module "naming" {
  source = "../../modules/naming"
}

module "logs" {
  source = "../../modules/bucket"

  name      = "${module.naming.prefix}-logs-${var.env}"
  versioned = false
}

module "data" {
  for_each = toset(["raw", "curated"])
  source   = "../../modules/bucket"

  name = "${module.naming.prefix}-${each.key}"
}

module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.8.1"
}

provider "aws" {
  region = var.region
}

resource "random_id" "suffix" {
  byte_length = 4
}

output "logs_arn" {
  value = module.logs.arn
}

output "suffix" {
  description = "Random suffix."
  value       = random_id.suffix.hex
}
