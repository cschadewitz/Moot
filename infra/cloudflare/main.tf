###############################################################################
# Moot on Cloudflare Workers: one Worker (HTTP + cron), Hyperdrive in front of an existing PostgreSQL 16 database.
###############################################################################

locals {
  bundle_path = coalesce(var.worker_bundle_path, "${path.module}/../../apps/worker/dist/worker.js")

  workers_dev_url = var.workers_dev_subdomain == null ? null : "https://${var.worker_name}.${var.workers_dev_subdomain}.workers.dev"
  public_base_url = coalesce(
    var.public_base_url,
    var.custom_domain == null ? null : "https://${var.custom_domain}",
    var.workers_dev_enabled ? local.workers_dev_url : null,
  )

  # Origin database: from database_url or the separate variables.
  db_url_parts = var.database_url == null ? null : regex(
    "^postgres(?:ql)?://(?P<user>[^:@/?#%]+):(?P<password>[^@/?#%]+)@(?P<host>[^:/?#@]+)(?::(?P<port>[0-9]{1,5}))?/(?P<database>[^/?#]+)",
    var.database_url
  )
  db = var.database_url != null ? {
    host     = local.db_url_parts.host
    port     = tonumber(coalesce(local.db_url_parts.port, "5432"))
    database = local.db_url_parts.database
    user     = local.db_url_parts.user
    password = local.db_url_parts.password
    } : {
    host     = var.database_host
    port     = var.database_port
    database = var.database_name
    user     = var.database_user
    password = var.database_password
  }

  secrets = {
    encryption_key = var.encryption_key != null ? var.encryption_key : random_bytes.encryption_key.base64
    session_secret = var.session_secret != null ? var.session_secret : random_password.session_secret.result
    admin_token    = var.admin_token != null ? var.admin_token : random_password.admin_token.result
    owner_secret   = var.owner_secret != null ? var.owner_secret : random_password.owner_secret.result
  }

  # Plain-text vars (contracts/config.md names). Nulls are dropped.
  plain_vars = merge(
    { for k, v in {
      PUBLIC_BASE_URL           = local.public_base_url
      MOOT_LOG_LEVEL            = var.log_level
      MOOT_NOTIFY_AGENT         = var.notify_agent
      MOOT_RETENTION_BODY_DAYS  = tostring(var.retention_body_days)
      MOOT_RETENTION_AUDIT_DAYS = tostring(var.retention_audit_days)
      MOOT_MIGRATE_ON_START     = tostring(var.migrate_on_start)
      MOOT_DISPATCH_AFTER_POST  = tostring(var.dispatch_after_post)
      MOOT_GITHUB_CLIENT_ID     = var.github_client_id
      MOOT_OWNER_GITHUB_LOGIN   = var.owner_github_login
    } : k => v if v != null },
    var.extra_vars,
  )

  # Secret-text vars. The key list is not secret; the values are.
  secret_vars = merge(
    {
      MOOT_ENCRYPTION_KEY = local.secrets.encryption_key
      MOOT_SESSION_SECRET = local.secrets.session_secret
      MOOT_ADMIN_TOKEN    = local.secrets.admin_token
      MOOT_OWNER_SECRET   = local.secrets.owner_secret
    },
    var.github_client_secret == null ? {} : { MOOT_GITHUB_CLIENT_SECRET = var.github_client_secret },
    var.wake_secrets,
  )
  secret_var_names = sort(nonsensitive(keys(local.secret_vars)))
}

###############################################################################
# Generated secrets
###############################################################################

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

###############################################################################
# Hyperdrive (connection pooling to the origin database)
###############################################################################

resource "cloudflare_hyperdrive_config" "moot" {
  account_id = var.cloudflare_account_id
  name       = "${var.worker_name}-db"

  origin = {
    scheme   = "postgres"
    host     = local.db.host
    port     = local.db.port
    database = local.db.database
    user     = local.db.user
    password = local.db.password
  }

  # Moot reads fresh state in tight loops (wait_for_messages polls every second, the dispatcher scans the wake
  # outbox): cached query results would hide new messages, so Hyperdrive's query cache is off.
  caching = {
    disabled = true
  }

  origin_connection_limit = var.hyperdrive_origin_connection_limit

  # Cloudflare reports an empty mTLS block for a config without client certificates. Stating it here keeps
  # the plan empty after an apply.
  mtls = {}

  lifecycle {
    # Cloudflare never returns the origin password. A refresh reads it back as unset, so every later plan
    # would show a change, and an in-place update would send a blank password, which Cloudflare rejects.
    # The config is therefore never updated in place: any change to its inputs replaces it
    # (terraform_data.hyperdrive_inputs below), and the Worker binding follows the new ID.
    ignore_changes       = all
    replace_triggered_by = [terraform_data.hyperdrive_inputs]
  }
}

# Changes whenever a setting of the Hyperdrive config changes. It is computed from the effective origin
# (local.db), so database_url and the separate database_* variables behave the same, and the same origin
# given in either form produces the same value. Holds only a digest.
resource "terraform_data" "hyperdrive_inputs" {
  triggers_replace = sha256(jsonencode({
    name                    = "${var.worker_name}-db"
    scheme                  = "postgres"
    host                    = local.db.host
    port                    = local.db.port
    database                = local.db.database
    user                    = local.db.user
    password                = local.db.password
    caching_disabled        = true
    origin_connection_limit = var.hyperdrive_origin_connection_limit
  }))
}

moved {
  from = terraform_data.database_url
  to   = terraform_data.hyperdrive_inputs
}

###############################################################################
# Worker
###############################################################################

resource "cloudflare_workers_script" "moot" {
  account_id  = var.cloudflare_account_id
  script_name = var.worker_name

  # The single ES module produced by `npm run build` (apps/worker/scripts/bundle.mjs).
  content_file   = local.bundle_path
  content_sha256 = filesha256(local.bundle_path)
  main_module    = "worker.js"

  compatibility_date  = var.compatibility_date
  compatibility_flags = ["nodejs_compat"]

  # Every element carries the same keys so the list has one element type.
  bindings = concat(
    [{ type = "hyperdrive", name = "HYPERDRIVE", id = cloudflare_hyperdrive_config.moot.id, text = null }],
    [for name in sort(keys(local.plain_vars)) : { type = "plain_text", name = name, id = null, text = local.plain_vars[name] }],
    [for name in local.secret_var_names : { type = "secret_text", name = name, id = null, text = local.secret_vars[name] }],
  )

  observability = {
    enabled            = var.observability_enabled
    head_sampling_rate = var.observability_head_sampling_rate
    logs = {
      enabled            = var.observability_enabled
      head_sampling_rate = var.observability_head_sampling_rate
      invocation_logs    = true
    }
  }

  lifecycle {
    precondition {
      condition     = fileexists(local.bundle_path)
      error_message = "Worker bundle not found at ${local.bundle_path}. Run `npm ci && npm run build` at the repository root first."
    }
  }
}

# Wake dispatcher, retention purge, pending alerts and OAuth cleanup run from this trigger (scheduled handler).
resource "cloudflare_workers_cron_trigger" "moot" {
  account_id  = var.cloudflare_account_id
  script_name = cloudflare_workers_script.moot.script_name
  schedules   = [{ cron = "* * * * *" }]
}

###############################################################################
# Public hostname
###############################################################################

resource "cloudflare_workers_script_subdomain" "moot" {
  account_id       = var.cloudflare_account_id
  script_name      = cloudflare_workers_script.moot.script_name
  enabled          = var.workers_dev_enabled
  previews_enabled = false
}

resource "cloudflare_workers_custom_domain" "moot" {
  count = var.custom_domain == null ? 0 : 1

  account_id = var.cloudflare_account_id
  zone_id    = var.zone_id
  hostname   = var.custom_domain
  service    = cloudflare_workers_script.moot.script_name

  lifecycle {
    # Cloudflare fills in the deprecated `environment` attribute as "production", and the provider would
    # otherwise plan a replacement of the domain on every run.
    ignore_changes = [environment]
  }
}
