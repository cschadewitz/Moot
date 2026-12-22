###############################################################################
# Key Vault (RBAC mode) and the secrets each role reads through its identity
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

# Database passwords: letters and digits only, so they sit in URLs without
# escaping. The server admin is used only by the migration job, to create the
# roles below; the apps never see it.
resource "random_password" "postgres" {
  for_each = toset(["admin", "migrator", "api", "dispatcher"])

  length      = 40
  special     = false
  min_upper   = 2
  min_lower   = 2
  min_numeric = 2
}

locals {
  postgres_admin_login = "mootadmin"

  # Database roles (contracts/database.md, "Roles"): the migration job connects
  # as the admin to create and update the other three, runs the migrations as
  # moot_migrator (owner of the schema) and gives the runtime roles row access
  # only. The apps cannot change the schema or create roles.
  postgres_logins = {
    admin      = local.postgres_admin_login
    migrator   = "moot_migrator"
    api        = "moot_api"
    dispatcher = "moot_dispatcher"
  }
  database_urls = {
    for role, login in local.postgres_logins : role => format(
      "postgres://%s:%s@%s:5432/%s?sslmode=require",
      login,
      urlencode(random_password.postgres[role].result),
      azurerm_postgresql_flexible_server.this.fqdn,
      azurerm_postgresql_flexible_server_database.moot.name,
    )
  }

  # Key Vault secret names are fixed (contracts/config.md). The name list is kept
  # apart from the (sensitive) values so it can drive for_each.
  core_secret_names = [
    "postgres-admin-url", "database-url-migrator", "database-url-api", "database-url-dispatcher",
    "encryption-key", "session-secret", "admin-token", "owner-secret",
  ]
  core_secret_values = {
    "postgres-admin-url"      = local.database_urls.admin
    "database-url-migrator"   = local.database_urls.migrator
    "database-url-api"        = local.database_urls.api
    "database-url-dispatcher" = local.database_urls.dispatcher
    "encryption-key"          = var.encryption_key != null ? var.encryption_key : random_bytes.encryption_key.base64
    "session-secret"          = var.session_secret != null ? var.session_secret : random_password.session_secret.result
    "admin-token"             = var.admin_token != null ? var.admin_token : random_password.admin_token.result
    "owner-secret"            = var.owner_secret != null ? var.owner_secret : random_password.owner_secret.result
  }

  github_sign_in_enabled = var.github_client_id != null

  # Wake secrets: env var name => Key Vault secret name. Keys are not secret.
  wake_secret_names = {
    for k in nonsensitive(keys(var.wake_secrets)) :
    k => "wake-secret-${lower(replace(trimprefix(k, "MOOT_WAKE_SECRET_"), "_", "-"))}"
  }

  # Environment variable => Key Vault secret name, per role. Each role's
  # identity can read exactly these secrets and no others.
  secret_env = {
    api = merge(
      {
        DATABASE_URL        = "database-url-api"
        MOOT_ENCRYPTION_KEY = "encryption-key"
        MOOT_SESSION_SECRET = "session-secret"
        MOOT_ADMIN_TOKEN    = "admin-token"
        MOOT_OWNER_SECRET   = "owner-secret"
      },
      local.github_sign_in_enabled ? { MOOT_GITHUB_CLIENT_SECRET = "github-client-secret" } : {},
    )
    # The dispatcher sends the wakes, so it alone gets the wake secrets.
    dispatcher = merge(
      {
        DATABASE_URL        = "database-url-dispatcher"
        MOOT_ENCRYPTION_KEY = "encryption-key"
      },
      local.wake_secret_names,
    )
    migrate = {
      DATABASE_URL                   = "database-url-migrator"
      MOOT_DB_ADMIN_URL              = "postgres-admin-url"
      MOOT_DB_RUNTIME_URL_API        = "database-url-api"
      MOOT_DB_RUNTIME_URL_DISPATCHER = "database-url-dispatcher"
    }
  }

  # "<role>/<secret>" => assignment. Keys are known at plan time.
  secret_readers = merge([
    for role, env in local.secret_env : {
      for name in distinct(values(env)) : "${role}/${name}" => { role = role, secret = name }
    }
  ]...)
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

locals {
  # Key Vault secret name => secret, for the role assignments and app references.
  key_vault_secrets = merge(
    azurerm_key_vault_secret.core,
    { for s in azurerm_key_vault_secret.github_client_secret : s.name => s },
    { for env_name, s in azurerm_key_vault_secret.wake : local.wake_secret_names[env_name] => s },
  )
}

# Each role's identity may read only its own secrets: "Key Vault Secrets User"
# scoped to the individual secret, never to the whole vault.
resource "azurerm_role_assignment" "secret_reader" {
  for_each = local.secret_readers

  scope                = local.key_vault_secrets[each.value.secret].resource_versionless_id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.this[each.value.role].principal_id
  principal_type       = "ServicePrincipal"
}
