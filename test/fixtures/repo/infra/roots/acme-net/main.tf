terraform {
  backend "local" {
    path = "net.tfstate"
  }
}

variable "cidr" {
  type = string
}

resource "terraform_data" "net" {
  input = var.cidr
}
