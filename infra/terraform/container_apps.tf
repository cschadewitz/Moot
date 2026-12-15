###############################################################################
# Container Apps environment and the two apps (moot-api, moot-dispatcher)
###############################################################################

resource "azurerm_container_app_environment" "this" {
  name                       = local.names.environment
  location                   = azurerm_resource_group.this.location
  resource_group_name        = azurerm_resource_group.this.name
  log_analytics_workspace_id = azurerm_log_analytics_workspace.this.id
  infrastructure_subnet_id   = var.container_apps_subnet_id
  tags                       = local.tags
}

locals {
  image = coalesce(var.image, "${azurerm_container_registry.this.login_server}/moot:${var.image_tag}")

  # The api app's default hostname is <app name>.<environment default domain>.
  # Building it from the environment (not from the app's own ingress.fqdn)
  # avoids a dependency cycle: the app needs PUBLIC_BASE_URL at creation.
  api_default_fqdn = "${local.names.api}.${azurerm_container_app_environment.this.default_domain}"

  public_hostname = (
    var.custom_domain != null ? var.custom_domain :
    var.front_door_enabled ? one(azurerm_cdn_frontdoor_endpoint.this[*].host_name) :
    local.api_default_fqdn
  )
  public_base_url = "https://${local.public_hostname}"

  # Container App secret name => Key Vault secret. Versionless IDs: Container
  # Apps refreshes them (within about 30 minutes) and replicas see a rotated
  # value after a restart.
  core_app_secrets = {
    for name in local.core_secret_names : name => azurerm_key_vault_secret.core[name].versionless_id
  }
  wake_app_secrets = {
    for env_name, kv_name in local.wake_secret_names : kv_name => azurerm_key_vault_secret.wake[env_name].versionless_id
  }
  github_app_secrets = {
    for s in azurerm_key_vault_secret.github_client_secret : s.name => s.versionless_id
  }

  # Environment variable => Container App secret name.
  common_secret_env = merge(
    {
      DATABASE_URL        = "database-url"
      MOOT_ENCRYPTION_KEY = "encryption-key"
      MOOT_SESSION_SECRET = "session-secret"
    },
    { for env_name, kv_name in local.wake_secret_names : env_name => kv_name },
  )
  api_secret_env = merge(
    local.common_secret_env,
    {
      MOOT_ADMIN_TOKEN  = "admin-token"
      MOOT_OWNER_SECRET = "owner-secret"
    },
    local.github_sign_in_enabled ? { MOOT_GITHUB_CLIENT_SECRET = "github-client-secret" } : {},
  )

  # Plain settings shared by both roles (see contracts/config.md).
  common_env = merge(
    var.extra_env,
    {
      PUBLIC_BASE_URL           = local.public_base_url
      PORT                      = "8080"
      MOOT_LOG_LEVEL            = var.log_level
      MOOT_RETENTION_BODY_DAYS  = tostring(var.retention_body_days)
      MOOT_RETENTION_AUDIT_DAYS = tostring(var.retention_audit_days)
    },
    var.notify_agent != null ? { MOOT_NOTIFY_AGENT = var.notify_agent } : {},
  )
  api_env = merge(
    local.common_env,
    {
      MOOT_ROLE        = "api"
      MOOT_TRUST_PROXY = "true"
      # Each proxy appends to X-Forwarded-For; the client is this many entries from the right.
      MOOT_PROXY_HOPS       = var.front_door_enabled ? "2" : "1"
      MOOT_MIGRATE_ON_START = "true" # advisory-locked, safe with several replicas
    },
    local.github_sign_in_enabled ? {
      MOOT_GITHUB_CLIENT_ID   = var.github_client_id
      MOOT_OWNER_GITHUB_LOGIN = var.owner_github_login
    } : {},
  )
  dispatcher_env = merge(
    local.common_env,
    {
      MOOT_ROLE             = "dispatcher"
      MOOT_MIGRATE_ON_START = "false" # the api app migrates
    },
  )

  # The api app gets every secret; the dispatcher only what it needs.
  api_app_secrets        = merge(local.core_app_secrets, local.wake_app_secrets, local.github_app_secrets)
  dispatcher_app_secrets = { for k, v in local.api_app_secrets : k => v if contains(values(local.common_secret_env), k) }
}

resource "azurerm_container_app" "api" {
  count = var.deploy_apps ? 1 : 0

  name                         = local.names.api
  resource_group_name          = azurerm_resource_group.this.name
  container_app_environment_id = azurerm_container_app_environment.this.id
  revision_mode                = "Single"
  tags                         = local.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.apps.id]
  }

  registry {
    server   = azurerm_container_registry.this.login_server
    identity = azurerm_user_assigned_identity.apps.id
  }

  dynamic "secret" {
    for_each = local.api_app_secrets
    content {
      name                = secret.key
      key_vault_secret_id = secret.value
      identity            = azurerm_user_assigned_identity.apps.id
    }
  }

  ingress {
    external_enabled           = true
    target_port                = 8080
    transport                  = "auto"
    allow_insecure_connections = false

    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas = var.api_min_replicas
    max_replicas = var.api_max_replicas

    http_scale_rule {
      name                = "http-concurrency"
      concurrent_requests = tostring(var.api_http_concurrency)
    }

    container {
      name   = "moot"
      image  = local.image
      cpu    = var.api_cpu
      memory = "${var.api_cpu * 2}Gi"

      dynamic "env" {
        for_each = local.api_env
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.api_secret_env
        content {
          name        = env.key
          secret_name = env.value
        }
      }

      # Migrations run before the HTTP server listens, so give startup up to
      # about 2 minutes before liveness takes over.
      startup_probe {
        transport               = "HTTP"
        path                    = "/healthz"
        port                    = 8080
        initial_delay           = 2
        interval_seconds        = 5
        timeout                 = 3
        failure_count_threshold = 24
      }

      liveness_probe {
        transport               = "HTTP"
        path                    = "/healthz"
        port                    = 8080
        interval_seconds        = 15
        timeout                 = 3
        failure_count_threshold = 3
      }

      readiness_probe {
        transport               = "HTTP"
        path                    = "/readyz"
        port                    = 8080
        interval_seconds        = 10
        timeout                 = 5
        failure_count_threshold = 3
        success_count_threshold = 1
      }
    }
  }

  # The identity must be able to pull the image and read the secrets before
  # the first revision starts.
  depends_on = [
    azurerm_role_assignment.apps_acr_pull,
    azurerm_role_assignment.apps_kv_secrets_user,
  ]
}

resource "azurerm_container_app" "dispatcher" {
  count = var.deploy_apps ? 1 : 0

  name                         = local.names.dispatcher
  resource_group_name          = azurerm_resource_group.this.name
  container_app_environment_id = azurerm_container_app_environment.this.id
  revision_mode                = "Single"
  tags                         = local.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.apps.id]
  }

  registry {
    server   = azurerm_container_registry.this.login_server
    identity = azurerm_user_assigned_identity.apps.id
  }

  dynamic "secret" {
    for_each = local.dispatcher_app_secrets
    content {
      name                = secret.key
      key_vault_secret_id = secret.value
      identity            = azurerm_user_assigned_identity.apps.id
    }
  }

  # No ingress: the dispatcher only polls the database and calls out. Its
  # port 8080 serves /healthz and /readyz for the probes.
  template {
    # Exactly one replica. During a revision change the old and new replica
    # overlap briefly; the outbox uses SKIP LOCKED, so that is safe.
    min_replicas = 1
    max_replicas = 1

    container {
      name   = "moot"
      image  = local.image
      cpu    = var.dispatcher_cpu
      memory = "${var.dispatcher_cpu * 2}Gi"

      dynamic "env" {
        for_each = local.dispatcher_env
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.common_secret_env
        content {
          name        = env.key
          secret_name = env.value
        }
      }

      startup_probe {
        transport               = "HTTP"
        path                    = "/healthz"
        port                    = 8080
        initial_delay           = 2
        interval_seconds        = 5
        timeout                 = 3
        failure_count_threshold = 24
      }

      liveness_probe {
        transport               = "HTTP"
        path                    = "/healthz"
        port                    = 8080
        interval_seconds        = 15
        timeout                 = 3
        failure_count_threshold = 3
      }
    }
  }

  # Create after the api app, which applies the database migrations.
  depends_on = [
    azurerm_container_app.api,
    azurerm_role_assignment.apps_acr_pull,
    azurerm_role_assignment.apps_kv_secrets_user,
  ]
}

###############################################################################
# Optional custom domain on moot-api (without Front Door)
###############################################################################

locals {
  aca_custom_domain = var.custom_domain != null && !var.front_door_enabled
}

# Adds the hostname to moot-api. Azure checks the asuid TXT record here, so the
# DNS records must exist first (README.md, "Custom domain").
resource "azurerm_container_app_custom_domain" "api" {
  count = local.aca_custom_domain && var.deploy_apps ? 1 : 0

  name             = var.custom_domain
  container_app_id = azurerm_container_app.api[0].id

  lifecycle {
    # The managed certificate is bound outside Terraform (see the
    # custom_domain_bind_command output); do not undo that binding.
    ignore_changes = [certificate_binding_type, container_app_environment_certificate_id]
  }
}

# Free managed certificate, issued once the domain validates.
resource "azurerm_container_app_environment_managed_certificate" "api" {
  count = local.aca_custom_domain && var.deploy_apps ? 1 : 0

  name                         = "mc-${local.names.api}"
  container_app_environment_id = azurerm_container_app_environment.this.id
  subject_name                 = var.custom_domain
  domain_control_validation    = var.custom_domain_validation_method
  tags                         = local.tags

  depends_on = [azurerm_container_app_custom_domain.api]
}
