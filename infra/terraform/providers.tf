provider "azurerm" {
  # azurerm 4.x needs a subscription. Leave var.subscription_id unset to use
  # ARM_SUBSCRIPTION_ID from the environment (see README.md).
  subscription_id = var.subscription_id

  # Container Apps (Microsoft.App) is not in the provider's default "legacy"
  # registration set. Registering needs subscription-level rights; if you do
  # not have them, run `az provider register --namespace Microsoft.App` once
  # as someone who does.
  resource_providers_to_register = ["Microsoft.App"]

  features {
    key_vault {
      # Keep a destroyed vault in soft-deleted state (free, recoverable) rather
      # than purging it. Purge by hand with `az keyvault purge` when sure.
      purge_soft_delete_on_destroy          = false
      purge_soft_deleted_secrets_on_destroy = false
      recover_soft_deleted_key_vaults       = true
      recover_soft_deleted_secrets          = true
    }

    resource_group {
      prevent_deletion_if_contains_resources = true
    }
  }
}
