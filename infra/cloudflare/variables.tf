###############################################################################
# Cloudflare account
###############################################################################

variable "cloudflare_account_id" {
  description = "Cloudflare account ID (32 hex characters; dashboard > Workers & Pages > Account details)."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.cloudflare_account_id))
    error_message = "cloudflare_account_id must be 32 lowercase hex characters."
  }
}

variable "cloudflare_api_token" {
  description = "Cloudflare API token. Leave null and export CLOUDFLARE_API_TOKEN instead (keeps it out of tfvars). Scopes: see README.md."
  type        = string
  default     = null
  sensitive   = true
}

variable "worker_name" {
  description = "Worker script name. Also the first label of the workers.dev hostname (<worker_name>.<workers_dev_subdomain>.workers.dev) and the prefix of the Hyperdrive config and email relay names."
  type        = string
  default     = "moot"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,50}[a-z0-9])?$", var.worker_name))
    error_message = "worker_name must be 1-52 lowercase letters, digits or '-', not starting or ending with '-'."
  }
}

variable "worker_bundle_path" {
  description = "Path of the bundled Worker (built by `npm run build` at the repository root). Null means ../../apps/worker/dist/worker.js relative to this directory."
  type        = string
  default     = null
}

variable "compatibility_date" {
  description = "Workers compatibility date. The bundle is tested with 2026-11-01 and the nodejs_compat flag (always set)."
  type        = string
  default     = "2026-11-01"

  validation {
    condition     = can(regex("^\\d{4}-\\d{2}-\\d{2}$", var.compatibility_date))
    error_message = "compatibility_date must look like YYYY-MM-DD."
  }
}

###############################################################################
# Public hostname
###############################################################################

variable "workers_dev_enabled" {
  description = "Serve the Worker on <worker_name>.<workers_dev_subdomain>.workers.dev."
  type        = bool
  default     = true
}

variable "workers_dev_subdomain" {
  description = "Your account's workers.dev subdomain (the <name> in <name>.workers.dev; dashboard > Workers & Pages > Account details). Needed to build PUBLIC_BASE_URL when no custom_domain is set."
  type        = string
  default     = null

  validation {
    condition     = var.workers_dev_subdomain == null || can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", coalesce(var.workers_dev_subdomain, "x")))
    error_message = "workers_dev_subdomain must be the bare subdomain label, e.g. \"acme\" for acme.workers.dev."
  }
}

variable "custom_domain" {
  description = "Optional hostname for Moot on a zone in this account (e.g. moot.example.com). Becomes PUBLIC_BASE_URL. Cloudflare creates the DNS record and certificate."
  type        = string
  default     = null

  validation {
    condition     = var.custom_domain == null || can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", coalesce(var.custom_domain, "x.y")))
    error_message = "custom_domain must be a lowercase hostname such as moot.example.com (no scheme, no path)."
  }

  validation {
    condition     = var.custom_domain == null || var.zone_id != null
    error_message = "custom_domain needs zone_id (the zone that holds the hostname)."
  }

  validation {
    condition     = var.custom_domain != null || var.public_base_url != null || (var.workers_dev_enabled && var.workers_dev_subdomain != null)
    error_message = "Moot needs a public URL: set custom_domain, or workers_dev_enabled = true with workers_dev_subdomain, or public_base_url."
  }
}

variable "zone_id" {
  description = "Zone ID for custom_domain, the optional rate-limiting ruleset and (by default) the email relay route."
  type        = string
  default     = null

  validation {
    condition     = var.zone_id == null || can(regex("^[0-9a-f]{32}$", coalesce(var.zone_id, "x")))
    error_message = "zone_id must be 32 lowercase hex characters."
  }
}

variable "public_base_url" {
  description = "Override PUBLIC_BASE_URL (origin without trailing slash). Normally derived: https://<custom_domain>, else the workers.dev URL. Changing it changes the OAuth issuer, so connected OAuth clients must reconnect."
  type        = string
  default     = null

  validation {
    condition     = var.public_base_url == null || can(regex("^https://[^/?#]+$", coalesce(var.public_base_url, "https://x")))
    error_message = "public_base_url must be an https:// origin without a path or trailing slash."
  }
}

###############################################################################
# Database (PostgreSQL 16 behind Hyperdrive)
###############################################################################

variable "database_url" {
  description = "Origin database as postgres://user:password@host[:port]/database (query string ignored; Hyperdrive always uses TLS). Give this or the database_* variables. The password must not need URL escaping here; use database_password for passwords with special characters."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition = var.database_url == null || can(regex(
      "^postgres(?:ql)?://[^:@/?#%]+:[^@/?#%]+@[^:/?#@]+(?::[0-9]{1,5})?/[^/?#]+(?:\\?.*)?$",
      coalesce(var.database_url, "postgres://u:p@h/d")
    ))
    error_message = "database_url must look like postgres://user:password@host[:port]/database, with no percent-escapes (use the database_* variables for such passwords)."
  }

  validation {
    condition     = (var.database_url == null) != (var.database_host == null)
    error_message = "Set exactly one of database_url or database_host (with database_user, database_password, database_name)."
  }
}

variable "database_host" {
  description = "Origin database hostname (alternative to database_url). Must be reachable from Cloudflare over the internet with TLS, e.g. the direct connection host of a Supabase project."
  type        = string
  default     = null

  validation {
    condition     = var.database_host == null || (var.database_user != null && var.database_password != null)
    error_message = "database_host needs database_user and database_password."
  }
}

variable "database_port" {
  description = "Origin database port (used with database_host)."
  type        = number
  default     = 5432

  validation {
    condition     = var.database_port >= 1 && var.database_port <= 65535 && floor(var.database_port) == var.database_port
    error_message = "database_port must be a port number."
  }
}

variable "database_name" {
  description = "Origin database name (used with database_host)."
  type        = string
  default     = "moot"
}

variable "database_user" {
  description = "Origin database user (used with database_host). Row access is enough when migrate_on_start is false and the migration job runs as another role; otherwise it also needs DDL rights."
  type        = string
  default     = null
}

variable "database_password" {
  description = "Origin database password (used with database_host)."
  type        = string
  default     = null
  sensitive   = true
}

variable "hyperdrive_origin_connection_limit" {
  description = "Soft cap on connections Hyperdrive opens to the origin. Keep it below the server's max_connections minus other users. It is always set: left unset, Cloudflare fills in its own default and every later plan shows a change."
  type        = number
  default     = 20
  nullable    = false

  validation {
    condition     = var.hyperdrive_origin_connection_limit >= 5
    error_message = "hyperdrive_origin_connection_limit must be at least 5."
  }
}

###############################################################################
# Moot runtime settings (Worker vars, see contracts/config.md)
###############################################################################

variable "log_level" {
  description = "MOOT_LOG_LEVEL."
  type        = string
  default     = "info"

  validation {
    condition     = contains(["debug", "info", "warn", "error"], var.log_level)
    error_message = "log_level must be debug, info, warn or error."
  }
}

variable "notify_agent" {
  description = "MOOT_NOTIFY_AGENT: agent id that receives owner alerts (e.g. grok). Null logs alerts only."
  type        = string
  default     = null

  validation {
    condition     = var.notify_agent == null || can(regex("^[a-z0-9][a-z0-9_-]{0,63}$", coalesce(var.notify_agent, "x")))
    error_message = "notify_agent must be an agent id: lowercase letters, digits, '_' or '-'."
  }
}

variable "retention_body_days" {
  description = "MOOT_RETENTION_BODY_DAYS: days to keep message bodies."
  type        = number
  default     = 30

  validation {
    condition     = var.retention_body_days >= 1 && var.retention_body_days <= 3650 && floor(var.retention_body_days) == var.retention_body_days
    error_message = "retention_body_days must be a whole number from 1 to 3650."
  }
}

variable "retention_audit_days" {
  description = "MOOT_RETENTION_AUDIT_DAYS: days to keep the audit log."
  type        = number
  default     = 180

  validation {
    condition     = var.retention_audit_days >= 1 && var.retention_audit_days <= 3650 && floor(var.retention_audit_days) == var.retention_audit_days
    error_message = "retention_audit_days must be a whole number from 1 to 3650."
  }
}

variable "dispatch_after_post" {
  description = "MOOT_DISPATCH_AFTER_POST: run one wake dispatcher pass right after a request that posted a message, so wakes leave within seconds. When false, wakes wait for the next cron minute."
  type        = bool
  default     = true
}

variable "migrate_on_start" {
  description = "MOOT_MIGRATE_ON_START: apply the bundled SQL migrations on the first request of each Worker isolate (advisory-locked). When false, the Worker only checks that none are pending and answers 503 until someone runs them."
  type        = bool
  default     = true
}

variable "extra_vars" {
  description = "Extra plain-text Worker vars, e.g. { MOOT_WAKE_NO_READ_ALERT_SECONDS = \"3600\" }. Cannot override the vars this configuration sets."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([
      for k in keys(var.extra_vars) : can(regex("^[A-Z][A-Z0-9_]*$", k)) && !contains([
        "DATABASE_URL", "HYPERDRIVE", "PUBLIC_BASE_URL", "MOOT_LOG_LEVEL", "MOOT_ENCRYPTION_KEY", "MOOT_SESSION_SECRET",
        "MOOT_ADMIN_TOKEN", "MOOT_OWNER_SECRET", "MOOT_GITHUB_CLIENT_ID", "MOOT_GITHUB_CLIENT_SECRET",
        "MOOT_OWNER_GITHUB_LOGIN", "MOOT_NOTIFY_AGENT", "MOOT_RETENTION_BODY_DAYS", "MOOT_RETENTION_AUDIT_DAYS",
        "MOOT_TRUST_PROXY", "MOOT_PROXY_HOPS", "MOOT_MIGRATE_ON_START", "MOOT_DISPATCH_AFTER_POST",
        "MOOT_ALLOW_PRIVATE_CALLBACKS", "MOOT_ALLOW_HTTP_CALLBACKS"
      ], k)
    ])
    error_message = "extra_vars keys must be UPPER_SNAKE_CASE and must not be a var this configuration sets. MOOT_ALLOW_PRIVATE_CALLBACKS / MOOT_ALLOW_HTTP_CALLBACKS are dev-only and not settable here."
  }
}

variable "wake_secrets" {
  description = "Wake secrets for agents whose wake_secret_ref is env:NAME, keyed by NAME (e.g. { MOOT_WAKE_SECRET_GROK = \"whsec_...\" }). Each becomes a secret_text binding, which the Worker sees in process.env."
  type        = map(string)
  default     = {}
  sensitive   = true

  validation {
    condition = alltrue([
      for k in keys(var.wake_secrets) :
      (can(regex("^[A-Z][A-Z0-9_]{0,99}$", k)) && !startswith(k, "MOOT_") || can(regex("^MOOT_WAKE_SECRET_[A-Z0-9_]+$", k)))
      && !contains(["DATABASE_URL", "PUBLIC_BASE_URL", "HYPERDRIVE"], k)
      && !contains(keys(var.extra_vars), k)
    ])
    error_message = "wake_secrets keys must be UPPER_SNAKE_CASE, not DATABASE_URL/PUBLIC_BASE_URL/HYPERDRIVE and not also in extra_vars; names starting with MOOT_ are only allowed as MOOT_WAKE_SECRET_<AGENT>."
  }

  validation {
    condition     = alltrue([for v in values(var.wake_secrets) : length(v) > 0])
    error_message = "wake_secrets values must not be empty."
  }
}

variable "observability_enabled" {
  description = "Turn on Workers Logs (Moot logs JSON lines through console.*)."
  type        = bool
  default     = true
}

variable "observability_head_sampling_rate" {
  description = "Share of requests whose logs are kept (0..1)."
  type        = number
  default     = 1

  validation {
    condition     = var.observability_head_sampling_rate >= 0 && var.observability_head_sampling_rate <= 1
    error_message = "observability_head_sampling_rate must be between 0 and 1."
  }
}

###############################################################################
# Secrets (generated unless given)
###############################################################################

variable "encryption_key" {
  description = "MOOT_ENCRYPTION_KEY: base64 of exactly 32 bytes (`openssl rand -base64 32`). Leave null to generate one. Must match any other deployment that shares the database. Changing it makes every stored provider secret unreadable."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.encryption_key == null || can(regex("^[A-Za-z0-9+/]{43}=$", coalesce(var.encryption_key, "x")))
    error_message = "encryption_key must be standard base64 of exactly 32 bytes (44 characters ending in '=')."
  }
}

variable "session_secret" {
  description = "MOOT_SESSION_SECRET (signs owner cookies and CSRF tokens; also the audit IP hash salt). Leave null to generate one."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.session_secret == null || length(coalesce(var.session_secret, "x")) >= 32
    error_message = "session_secret must be at least 32 characters."
  }
}

variable "admin_token" {
  description = "MOOT_ADMIN_TOKEN (bearer for /admin/v1). Leave null to generate one; read it with `terraform output -raw admin_token`."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.admin_token == null || length(coalesce(var.admin_token, "x")) >= 32
    error_message = "admin_token must be at least 32 characters."
  }
}

variable "owner_secret" {
  description = "MOOT_OWNER_SECRET (owner password on the OAuth authorize page). Leave null to generate one."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.owner_secret == null || length(coalesce(var.owner_secret, "x")) >= 16
    error_message = "owner_secret must be at least 16 characters."
  }
}

variable "github_client_id" {
  description = "MOOT_GITHUB_CLIENT_ID for optional GitHub sign-in on the admin pages and the authorize page. Set together with github_client_secret and owner_github_login."
  type        = string
  default     = null

  validation {
    condition     = (var.github_client_id == null) == (var.github_client_secret == null) && (var.github_client_id == null) == (var.owner_github_login == null)
    error_message = "GitHub sign-in needs all three of github_client_id, github_client_secret and owner_github_login (or none)."
  }
}

variable "github_client_secret" {
  description = "MOOT_GITHUB_CLIENT_SECRET for optional GitHub sign-in."
  type        = string
  default     = null
  sensitive   = true
}

variable "owner_github_login" {
  description = "MOOT_OWNER_GITHUB_LOGIN: the only GitHub login allowed to sign in as owner."
  type        = string
  default     = null

  validation {
    condition     = var.owner_github_login == null || can(regex("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$", coalesce(var.owner_github_login, "x")))
    error_message = "owner_github_login must be a GitHub username."
  }
}

###############################################################################
# Optional rate limiting (custom domain zone only)
###############################################################################

variable "rate_limit_enabled" {
  description = "Create a zone rate-limiting rule (http_ratelimit phase) for /mcp, /v1, /oauth and /admin on custom_domain. Needs custom_domain, zone_id and workers_dev_enabled = false. The zone must not already have an http_ratelimit entry-point ruleset (import it instead). Moot's own per-agent and per-IP limits apply either way."
  type        = bool
  default     = false

  validation {
    condition     = !var.rate_limit_enabled || var.custom_domain != null
    error_message = "rate_limit_enabled needs custom_domain (and zone_id): workers.dev traffic cannot be filtered by your zone's rules."
  }

  validation {
    condition     = !var.rate_limit_enabled || !var.workers_dev_enabled
    error_message = "rate_limit_enabled needs workers_dev_enabled = false: requests sent to the workers.dev URL skip your zone's rules, so the rule would only cover part of the traffic."
  }
}

variable "rate_limit_match_host" {
  description = "Limit the rate-limiting rule to requests for custom_domain. Cloudflare's Free plan only accepts the path (and verified bot) in a rate-limiting expression, so set this to false there: the rule then matches /mcp, /v1, /oauth and /admin on every hostname of the zone. Also leave rate_limit_exempt_cidrs empty on that plan."
  type        = bool
  default     = true
}

variable "rate_limit_requests_per_period" {
  description = "Requests per client IP (per Cloudflare data center) allowed in each period before blocking."
  type        = number
  default     = 120

  validation {
    condition     = var.rate_limit_requests_per_period >= 1 && floor(var.rate_limit_requests_per_period) == var.rate_limit_requests_per_period
    error_message = "rate_limit_requests_per_period must be a positive whole number."
  }
}

variable "rate_limit_period_seconds" {
  description = "Counting period in seconds. The Free plan allows only 10; paid plans allow 10, 60, 120, 300, 600 or 3600 (check your plan)."
  type        = number
  default     = 10

  validation {
    condition     = contains([10, 60, 120, 300, 600, 3600], var.rate_limit_period_seconds)
    error_message = "rate_limit_period_seconds must be one of 10, 60, 120, 300, 600, 3600."
  }
}

variable "rate_limit_mitigation_timeout_seconds" {
  description = "How long a client stays blocked once over the limit. The Free plan allows only 10."
  type        = number
  default     = 10

  validation {
    condition     = contains([0, 10, 60, 120, 300, 600, 3600, 86400], var.rate_limit_mitigation_timeout_seconds)
    error_message = "rate_limit_mitigation_timeout_seconds must be one of 0, 10, 60, 120, 300, 600, 3600, 86400."
  }
}

variable "rate_limit_exempt_cidrs" {
  description = "Client ranges the rate limit never applies to. Add Anthropic's and OpenAI's published egress ranges here (Claude and ChatGPT connectors call Moot from them, many users behind few IPs) so the rule cannot block those agents. See README.md."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.rate_limit_exempt_cidrs : can(cidrhost(c, 0))])
    error_message = "rate_limit_exempt_cidrs must be CIDR blocks such as 203.0.113.0/24 or 2001:db8::/32."
  }
}

###############################################################################
# Optional email relay (Email Routing -> Email Worker -> /ingest/email)
###############################################################################

variable "email_relay_enabled" {
  description = "Deploy apps/email-relay and an Email Routing rule that hands mail for email_relay_address to it. The relay checks Cloudflare's SPF/DKIM results and forwards the mail to Moot's email ingest (json_hmac). Create the ingest source first (README.md)."
  type        = bool
  default     = false

  validation {
    condition     = !var.email_relay_enabled || (var.email_relay_address != null && var.email_ingest_source_id != null && var.email_ingest_secret != null)
    error_message = "email_relay_enabled needs email_relay_address, email_ingest_source_id and email_ingest_secret."
  }

  validation {
    condition     = !var.email_relay_enabled || var.email_zone_id != null || var.zone_id != null
    error_message = "email_relay_enabled needs email_zone_id (or zone_id): the zone that receives mail for email_relay_address."
  }
}

variable "email_relay_address" {
  description = "Address on an Email Routing zone that receives agent replies, e.g. moot@example.com. Must equal the ingest source's moot_address."
  type        = string
  default     = null

  validation {
    condition     = var.email_relay_address == null || can(regex("^[^@\\s]+@[^@\\s]+\\.[a-z]{2,63}$", coalesce(var.email_relay_address, "a@b.cc")))
    error_message = "email_relay_address must be an email address."
  }
}

variable "email_zone_id" {
  description = "Zone that receives mail for email_relay_address. Null uses zone_id."
  type        = string
  default     = null

  validation {
    condition     = var.email_zone_id == null || can(regex("^[0-9a-f]{32}$", coalesce(var.email_zone_id, "x")))
    error_message = "email_zone_id must be 32 lowercase hex characters."
  }
}

variable "email_ingest_source_id" {
  description = "Moot email ingest source id (ing_...), from `moot admin ingest-sources create` or the seed file output. Its format must be json_hmac."
  type        = string
  default     = null

  validation {
    condition     = var.email_ingest_source_id == null || can(regex("^ing_[0-9A-HJKMNP-TV-Z]{26}$", coalesce(var.email_ingest_source_id, "x")))
    error_message = "email_ingest_source_id must look like ing_ followed by a 26-character ULID."
  }
}

variable "email_ingest_secret" {
  description = "The ingest source's HMAC secret (shown once when the source is created)."
  type        = string
  default     = null
  sensitive   = true
}

variable "email_relay_allowed_from" {
  description = "Optional: the relay rejects mail whose From is not this address before calling Moot (Moot checks it again). Usually the ingest source's allowed_from."
  type        = string
  default     = null
}

variable "email_relay_bundle_path" {
  description = "Path of the bundled email relay. Null means ../../apps/email-relay/dist/email-relay.js relative to this directory."
  type        = string
  default     = null
}

variable "email_routing_manage_zone" {
  description = "Also turn Email Routing on for the zone from Terraform. Leave false when Email Routing is already on (dashboard): destroying the setting turns Email Routing off for the whole zone."
  type        = bool
  default     = false
}

variable "moot_ingest_base_url" {
  description = "Base URL of the Moot deployment the email relay posts to. Null means this deployment's PUBLIC_BASE_URL; set it to use the relay in front of another deployment."
  type        = string
  default     = null

  validation {
    condition     = var.moot_ingest_base_url == null || can(regex("^https://[^/?#]+$", coalesce(var.moot_ingest_base_url, "https://x")))
    error_message = "moot_ingest_base_url must be an https:// origin without a path."
  }
}
