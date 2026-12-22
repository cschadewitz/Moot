# Remote state (recommended). Terraform state for this configuration holds every
# generated secret (database password, encryption key, admin token, ...), so keep
# it in a private, encrypted, access-controlled store and never commit it.
#
# Without a backend block Terraform uses a local terraform.tfstate file, which is
# fine for a first try. To use an Azure Storage backend, create the storage once
# (see README.md, "Remote state"), uncomment the block below, fill in the names
# and run `terraform init -migrate-state`.
#
# terraform {
#   backend "azurerm" {
#     resource_group_name  = "rg-moot-tfstate"
#     storage_account_name = "stmoottfstate12345" # globally unique, 3-24 lowercase letters/digits
#     container_name       = "tfstate"
#     key                  = "moot.tfstate"
#     use_azuread_auth     = true # needs "Storage Blob Data Contributor" on the account
#   }
# }
