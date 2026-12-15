terraform {
  # 1.9 is the first release whose variable validation rules may refer to other
  # variables (used below to check that related settings are given together).
  required_version = ">= 1.9"

  required_providers {
    azurerm = {
      source = "hashicorp/azurerm"
      # 4.69.0 added azurerm_container_app_environment_managed_certificate.
      # Validated against 4.81.0 (see .terraform.lock.hcl).
      version = "~> 4.69"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}
