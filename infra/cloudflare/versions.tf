terraform {
  # 1.9 is the first release whose variable validation rules may refer to other variables.
  required_version = ">= 1.9"

  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
      # Written against the 5.14 schema (attribute names checked offline, see README.md "Validation").
      version = "~> 5.14"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}
