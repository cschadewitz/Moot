terraform {
  # 1.9 is the first release whose variable validation rules may refer to other variables.
  required_version = ">= 1.9"

  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
      # Patch releases only: a newer minor release needs a rehearsal; the exact build is pinned in .terraform.lock.hcl,
      # which CI verifies with a real `terraform init` and `validate` (.github/workflows/ci.yml).
      version = "~> 5.30.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}
