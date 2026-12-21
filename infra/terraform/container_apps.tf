###############################################################################
# Container Apps environment, the two apps (moot-api, moot-dispatcher) and the
# migration job (moot-migrate)
###############################################################################

resource "azurerm_container_app_environment" "this" {
  name                       = local.names.environment
  location                   = azurerm_resource_group.this.location
  resource_group_name        = azurerm_resource_group.this.name
  log_analytics_workspace_id = azurerm_log_analytics_workspace.this.id
  infrastructure_subnet_id   = local.container_apps_subnet_id
  tags                       = local.tags

  lifecycle {
    # (A variable validation cannot check this: the two variables already
    # refer to each other.)
    precondition {
      condition     = var.container_apps_subnet_id == null || var.postgres_public_access || var.postgres_delegated_subnet_id != null
      error_message = "With a private database (the default), container_apps_subnet_id needs postgres_delegated_subnet_id and postgres_private_dns_zone_id in the same or a peered VNet. Leave all three unset to let Terraform create the network."
    }
  }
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

  # Per role: Container App secret name => Key Vault secret (versionless ID).
  # Container Apps refreshes versionless references (within about 30 minutes)
  # and replicas see a rotated value after a restart. Each role references only
  # the secrets its identity may read (keyvault.tf, local.secret_env).
  app_secrets = {
    for role, env in local.secret_env : role => {
      for name in distinct(values(env)) : name => local.key_vault_secrets[name].versionless_id
    }
  }

  # Behind Front Door, moot-api serves only requests carrying this profile's
  # X-Azure-FDID header and only from front_door_origin_ipv4_cidrs; only then is
  # the second X-Forwarded-For hop (Front Door's) trusted.
  front_door_id = var.front_door_enabled ? one(azurerm_cdn_frontdoor_profile.this[*].resource_guid) : null

  # Plain settings shared by both apps (see contracts/config.md).
  common_env = merge(
    var.extra_env,
    {
      PUBLIC_BASE_URL           = local.public_base_url
      PORT                      = "8080"
      MOOT_LOG_LEVEL            = var.log_level
      MOOT_RETENTION_BODY_DAYS  = tostring(var.retention_body_days)
      MOOT_RETENTION_AUDIT_DAYS = tostring(var.retention_audit_days)
      # The moot-migrate job applies migrations; the apps wait for it.
      MOOT_MIGRATE_ON_START = "false"
    },
    var.notify_agent != null ? { MOOT_NOTIFY_AGENT = var.notify_agent } : {},
  )
  api_env = merge(
    local.common_env,
    {
      MOOT_ROLE        = "api"
      MOOT_TRUST_PROXY = "true"
      # Each proxy appends to X-Forwarded-For; the client is this many entries from the right.
      MOOT_PROXY_HOPS = var.front_door_enabled ? "2" : "1"
    },
    var.front_door_enabled ? { MOOT_FRONT_DOOR_ID = local.front_door_id } : {},
    local.github_sign_in_enabled ? {
      MOOT_GITHUB_CLIENT_ID   = var.github_client_id
      MOOT_OWNER_GITHUB_LOGIN = var.owner_github_login
    } : {},
  )
  dispatcher_env = merge(
    local.common_env,
    {
      MOOT_ROLE = "dispatcher"
    },
  )
  migrate_env = {
    MOOT_LOG_LEVEL = var.log_level
  }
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
    identity_ids = [azurerm_user_assigned_identity.this["api"].id]
  }

  registry {
    server   = azurerm_container_registry.this.login_server
    identity = azurerm_user_assigned_identity.this["api"].id
  }

  dynamic "secret" {
    for_each = local.app_secrets.api
    content {
      name                = secret.key
      key_vault_secret_id = secret.value
      identity            = azurerm_user_assigned_identity.this["api"].id
    }
  }

  ingress {
    external_enabled           = true
    target_port                = 8080
    transport                  = "auto"
    allow_insecure_connections = false

    # With Front Door: accept connections from Front Door's backend ranges only.
    dynamic "ip_security_restriction" {
      for_each = var.front_door_enabled ? var.front_door_origin_ipv4_cidrs : []
      content {
        name             = "front-door-${ip_security_restriction.key}"
        description      = "AzureFrontDoor.Backend"
        action           = "Allow"
        ip_address_range = ip_security_restriction.value
      }
    }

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
        for_each = local.secret_env.api
        content {
          name        = env.key
          secret_name = env.value
        }
      }

      # /healthz answers as soon as the process listens; /readyz only once the
      # migrations are in place (applied by the moot-migrate job).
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
    azurerm_container_app_job.migrate,
    terraform_data.migrate,
    azurerm_role_assignment.acr_pull,
    azurerm_role_assignment.secret_reader,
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
    identity_ids = [azurerm_user_assigned_identity.this["dispatcher"].id]
  }

  registry {
    server   = azurerm_container_registry.this.login_server
    identity = azurerm_user_assigned_identity.this["dispatcher"].id
  }

  dynamic "secret" {
    for_each = local.app_secrets.dispatcher
    content {
      name                = secret.key
      key_vault_secret_id = secret.value
      identity            = azurerm_user_assigned_identity.this["dispatcher"].id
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
        for_each = local.secret_env.dispatcher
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

  depends_on = [
    azurerm_container_app_job.migrate,
    terraform_data.migrate,
    azurerm_role_assignment.acr_pull,
    azurerm_role_assignment.secret_reader,
  ]
}

###############################################################################
# Migration job (moot-migrate): run after every apply that changes the image
#   az containerapp job start -g <resource group> -n moot-migrate
# (output migrate_command). It connects as the server admin only to create or
# update the database roles, applies migrations as moot_migrator, and grants
# the runtime roles row access. The apps wait (/readyz 503) until it is done.
###############################################################################

resource "azurerm_container_app_job" "migrate" {
  count = var.deploy_apps ? 1 : 0

  name                         = local.names.migrate_job
  location                     = azurerm_resource_group.this.location
  resource_group_name          = azurerm_resource_group.this.name
  container_app_environment_id = azurerm_container_app_environment.this.id
  replica_timeout_in_seconds   = 900
  replica_retry_limit          = 1
  tags                         = local.tags

  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.this["migrate"].id]
  }

  registry {
    server   = azurerm_container_registry.this.login_server
    identity = azurerm_user_assigned_identity.this["migrate"].id
  }

  dynamic "secret" {
    for_each = local.app_secrets.migrate
    content {
      name                = secret.key
      key_vault_secret_id = secret.value
      identity            = azurerm_user_assigned_identity.this["migrate"].id
    }
  }

  template {
    container {
      name    = "migrate"
      image   = local.image
      cpu     = 0.25
      memory  = "0.5Gi"
      command = ["node", "apps/server/dist/migrate-job.js"]

      dynamic "env" {
        for_each = local.migrate_env
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.secret_env.migrate
        content {
          name        = env.key
          secret_name = env.value
        }
      }
    }
  }

  depends_on = [
    azurerm_role_assignment.acr_pull,
    azurerm_role_assignment.secret_reader,
  ]
}

# migrate_on_apply = true: `terraform apply` runs the job itself, after the job
# has the new image and before either app is updated, and stops (leaving the
# apps on their current revision) unless the migration succeeds with that exact
# image. Runs again whenever the image or the job's secrets change. Needs the
# Azure CLI, signed in, where Terraform runs (scripts/run-migration-job.sh).
resource "terraform_data" "migrate" {
  count = var.deploy_apps && var.migrate_on_apply ? 1 : 0

  triggers_replace = {
    job     = azurerm_container_app_job.migrate[0].id
    image   = local.image
    secrets = sha1(jsonencode(local.secret_env.migrate))
  }

  provisioner "local-exec" {
    command = "bash ${path.module}/scripts/run-migration-job.sh"
    environment = {
      RESOURCE_GROUP = azurerm_resource_group.this.name
      JOB_NAME       = azurerm_container_app_job.migrate[0].name
      EXPECTED_IMAGE = local.image
    }
  }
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
