data "azurerm_client_config" "current" {}

# Suffix for names that must be globally unique (registry, Key Vault, PostgreSQL).
resource "random_string" "suffix" {
  length  = 6
  lower   = true
  upper   = false
  numeric = true
  special = false
}

locals {
  suffix = coalesce(var.name_suffix, random_string.suffix.result)
  prefix = var.name_prefix

  names = {
    resource_group = coalesce(var.resource_group_name, "rg-${local.prefix}")
    log_analytics  = "log-${local.prefix}-${local.suffix}"
    environment    = "cae-${local.prefix}"
    identity       = "id-${local.prefix}"                                  # one per role: id-<prefix>-api, -dispatcher, -migrate
    registry       = "acr${replace(local.prefix, "-", "")}${local.suffix}" # 5-50 letters/digits
    key_vault      = "kv-${local.prefix}-${local.suffix}"                  # 3-24 characters
    postgres       = "psql-${local.prefix}-${local.suffix}"
    api            = "${local.prefix}-api"
    dispatcher     = "${local.prefix}-dispatcher"
    migrate_job    = "${local.prefix}-migrate"
    vnet           = "vnet-${local.prefix}"
    front_door     = "afd-${local.prefix}-${local.suffix}"
    waf_policy     = "waf${replace(local.prefix, "-", "")}${local.suffix}" # letters/digits only
  }

  tags = merge({
    app        = "moot"
    managed-by = "terraform"
  }, var.tags)
}

resource "azurerm_resource_group" "this" {
  name     = local.names.resource_group
  location = var.location
  tags     = local.tags
}

resource "azurerm_log_analytics_workspace" "this" {
  name                = local.names.log_analytics
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  sku                 = "PerGB2018"
  retention_in_days   = var.log_retention_days
  tags                = local.tags
}

# One identity per role, so each can read only its own Key Vault secrets
# (keyvault.tf): moot-api, moot-dispatcher and the moot-migrate job. Created
# before the apps so their role assignments can propagate before the first
# revision starts.
locals {
  roles = toset(["api", "dispatcher", "migrate"])
}

resource "azurerm_user_assigned_identity" "this" {
  for_each = local.roles

  name                = "${local.names.identity}-${each.key}"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  tags                = local.tags
}

###############################################################################
# Container registry
###############################################################################

resource "azurerm_container_registry" "this" {
  name                = local.names.registry
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  sku                 = "Basic"
  admin_enabled       = false
  tags                = local.tags
}

resource "azurerm_role_assignment" "acr_pull" {
  for_each = local.roles

  scope                = azurerm_container_registry.this.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.this[each.key].principal_id
  principal_type       = "ServicePrincipal"
}
