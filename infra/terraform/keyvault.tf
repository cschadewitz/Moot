###############################################################################
# Key Vault (RBAC mode) and the secrets the apps read through the identity
###############################################################################

resource "azurerm_key_vault" "this" {
  name                       = local.names.key_vault
  location                   = azurerm_resource_group.this.location
  resource_group_name        = azurerm_resource_group.this.name
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  soft_delete_retention_days = var.key_vault_soft_delete_retention_days
  purge_protection_enabled   = var.key_vault_purge_protection_enabled
  # Public endpoint: Container Apps resolves Key Vault references over it. Access
  # is still limited to principals holding a Key Vault data-plane role.
  public_network_access_enabled = true
  tags                          = local.tags
}

# Lets whoever runs Terraform write (and rotate) the secrets below.
resource "azurerm_role_assignment" "deployer_kv_secrets_officer" {
  scope                = azurerm_key_vault.this.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = data.azurerm_client_config.current.object_id
}

# Lets the apps' identity read secret values (Container Apps Key Vault references).
resource "azurerm_role_assignment" "apps_kv_secrets_user" {
  scope                = azurerm_key_vault.this.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.apps.principal_id
  principal_type       = "ServicePrincipal"
}

###############################################################################
# Generated secrets. Values live in Terraform state: protect the state.
# Rotate one with `terraform apply -replace=<address>` (README.md, "Rotating secrets").
###############################################################################

# MOOT_ENCRYPTION_KEY: exactly 32 random bytes, base64. Never rotate it casually:
# a new key makes every stored provider secret unreadable.
resource "random_bytes" "encryption_key" {
  length = 32
}

resource "random_password" "session_secret" {
  length  = 64
  special = false
}

resource "random_password" "admin_token" {
  length  = 48
  special = false
}

resource "random_password" "owner_secret" {
  length  = 32
  special = false
}

# Letters and digits only, so it can sit in the database URL without escaping.
resource "random_password" "postgres_admin" {
  length      = 40
  special     = false
  min_upper   = 2
  min_lower   = 2
  min_numeric = 2
}

locals {
  postgres_admin_login = "mootadmin"

  database_url = format(
    "postgres://%s:%s@%s:5432/%s?sslmode=require",
    local.postgres_admin_login,
    urlencode(random_password.postgres_admin.result),
    azurerm_postgresql_flexible_server.this.fqdn,
    azurerm_postgresql_flexible_server_database.moot.name,
  )

  # Key Vault secret names are fixed (contracts/config.md). The name list is kept
  # apart from the (sensitive) values so it can drive for_each.
  core_secret_names = ["database-url", "encryption-key", "session-secret", "admin-token", "owner-secret"]
  core_secret_values = {
    "database-url"   = local.database_url
    "encryption-key" = var.encryption_key != null ? var.encryption_key : random_bytes.encryption_key.base64
    "session-secret" = var.session_secret != null ? var.session_secret : random_password.session_secret.result
    "admin-token"    = var.admin_token != null ? var.admin_token : random_password.admin_token.result
    "owner-secret"   = var.owner_secret != null ? var.owner_secret : random_password.owner_secret.result
  }

  github_sign_in_enabled = var.github_client_id != null

  # Wake secrets: env var name => Key Vault secret name. Keys are not secret.
  wake_secret_names = {
    for k in nonsensitive(keys(var.wake_secrets)) :
    k => "wake-secret-${lower(replace(trimprefix(k, "MOOT_WAKE_SECRET_"), "_", "-"))}"
  }
}

# Secrets are written only after the database exists (depends_on below). Besides
# giving database-url its hostname, that wait (several minutes) lets the
# deployer's new "Key Vault Secrets Officer" assignment propagate, so the first
# apply does not fail with 403 ForbiddenByRbac.
resource "azurerm_key_vault_secret" "core" {
  for_each = toset(local.core_secret_names)

  name         = each.key
  value        = local.core_secret_values[each.key]
  key_vault_id = azurerm_key_vault.this.id
  content_type = "text/plain"
  tags         = local.tags

  depends_on = [
    azurerm_role_assignment.deployer_kv_secrets_officer,
    azurerm_postgresql_flexible_server_database.moot,
  ]
}

resource "azurerm_key_vault_secret" "github_client_secret" {
  count = local.github_sign_in_enabled ? 1 : 0

  name         = "github-client-secret"
  value        = var.github_client_secret
  key_vault_id = azurerm_key_vault.this.id
  content_type = "text/plain"
  tags         = local.tags

  depends_on = [
    azurerm_role_assignment.deployer_kv_secrets_officer,
    azurerm_postgresql_flexible_server_database.moot,
  ]
}

resource "azurerm_key_vault_secret" "wake" {
  for_each = local.wake_secret_names

  name         = each.value
  value        = var.wake_secrets[each.key]
  key_vault_id = azurerm_key_vault.this.id
  content_type = "text/plain"
  tags         = local.tags

  depends_on = [
    azurerm_role_assignment.deployer_kv_secrets_officer,
    azurerm_postgresql_flexible_server_database.moot,
  ]
}
