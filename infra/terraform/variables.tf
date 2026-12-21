###############################################################################
# General
###############################################################################

variable "subscription_id" {
  description = "Azure subscription ID to deploy into. Leave null to use the ARM_SUBSCRIPTION_ID environment variable."
  type        = string
  default     = null

  validation {
    condition     = var.subscription_id == null || can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.subscription_id))
    error_message = "subscription_id must be a subscription GUID."
  }
}

variable "location" {
  description = <<-EOT
    Azure region for every resource. Default eastus2: it offers every service used here
    (Container Apps, PostgreSQL Flexible Server Burstable, Key Vault, ACR), is one of the
    cheapest regions, and sits close to the US-hosted AI providers that call Moot.
    Pick a region near you or your agents, e.g. westeurope, swedencentral, uksouth.
  EOT
  type        = string
  default     = "eastus2"

  validation {
    condition     = can(regex("^[a-z][a-z0-9]+$", var.location))
    error_message = "location must be an Azure region name in lowercase without spaces, e.g. eastus2 or westeurope."
  }
}

variable "name_prefix" {
  description = "Prefix for resource names. The two apps are named <prefix>-api and <prefix>-dispatcher."
  type        = string
  default     = "moot"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,10}[a-z0-9]$", var.name_prefix)) && !strcontains(var.name_prefix, "--")
    error_message = "name_prefix must be 2-12 characters: lowercase letters, digits and single hyphens, starting with a letter and not ending with a hyphen."
  }
}

variable "name_suffix" {
  description = "Suffix that makes globally unique names (registry, Key Vault, PostgreSQL server) unique. Leave null to generate 6 random characters."
  type        = string
  default     = null

  validation {
    condition     = var.name_suffix == null || can(regex("^[a-z0-9]{3,8}$", var.name_suffix))
    error_message = "name_suffix must be 3-8 lowercase letters or digits."
  }
}

variable "resource_group_name" {
  description = "Name of the resource group to create. Defaults to rg-<name_prefix>."
  type        = string
  default     = null

  validation {
    condition     = var.resource_group_name == null || can(regex("^[-\\w\\._\\(\\)]{1,90}$", var.resource_group_name))
    error_message = "resource_group_name must be 1-90 characters: letters, digits, '-', '_', '.', '(' or ')'."
  }
}

variable "tags" {
  description = "Tags added to every resource (merged over app=moot, managed-by=terraform)."
  type        = map(string)
  default     = {}
}

###############################################################################
# Image and app rollout
###############################################################################

variable "deploy_apps" {
  description = <<-EOT
    Create the two Container Apps, the moot-migrate job (and the custom domain binding). The
    image must exist before they are created, so the first apply uses deploy_apps = false to
    build everything else (including the registry and the Key Vault access, which then has
    time to propagate), then `az acr build` pushes the image, then a second apply with the
    default (true) creates the apps and the job. See README.md.
  EOT
  type        = bool
  default     = true
}

variable "migrate_on_apply" {
  description = <<-EOT
    Run the moot-migrate job during `terraform apply`: after the job has the new image and before
    the apps are updated. The apply stops, and the apps keep their current revision, unless the
    migration succeeds with that exact image. Needs the Azure CLI, signed in to the subscription,
    on the machine that runs Terraform. Off by default: then run the job yourself after each apply
    (output migrate_command).
  EOT
  type        = bool
  default     = false
}

variable "image" {
  description = "Full image reference for the apps and the migration job. Leave null to use <registry login server>/moot:<image_tag> in the registry created here."
  type        = string
  default     = null

  validation {
    condition     = var.image == null || can(regex("^[a-z0-9][a-z0-9.:-]*(/[a-z0-9._-]+)+(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[0-9a-f]{64})?$", var.image))
    error_message = "image must be a full reference such as myregistry.azurecr.io/moot:1a2b3c4 or ghcr.io/owner/moot@sha256:<digest>."
  }
}

variable "image_tag" {
  description = "Tag of the moot image in the registry created here (ignored when image is set). Use a new tag per build (e.g. the git commit) so each apply rolls out a new revision."
  type        = string
  default     = "latest"

  validation {
    condition     = can(regex("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$", var.image_tag))
    error_message = "image_tag must be a valid container image tag (letters, digits, '_', '.', '-', at most 128 characters)."
  }
}

###############################################################################
# Moot runtime settings (environment variables, see contracts/config.md)
###############################################################################

variable "log_level" {
  description = "MOOT_LOG_LEVEL for both apps."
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
    condition     = var.notify_agent == null || can(regex("^[a-z0-9][a-z0-9_-]{0,63}$", var.notify_agent))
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

variable "extra_env" {
  description = "Extra plain (non-secret) environment variables for both apps, e.g. { MOOT_WAKE_NO_READ_ALERT_SECONDS = \"3600\" }. Cannot override the variables this configuration sets."
  type        = map(string)
  default     = {}

  validation {
    condition = alltrue([
      for k in keys(var.extra_env) : can(regex("^[A-Z][A-Z0-9_]*$", k)) && !contains([
        "DATABASE_URL", "PUBLIC_BASE_URL", "PORT", "MOOT_ROLE", "MOOT_LOG_LEVEL", "MOOT_ENCRYPTION_KEY",
        "MOOT_SESSION_SECRET", "MOOT_ADMIN_TOKEN", "MOOT_OWNER_SECRET", "MOOT_GITHUB_CLIENT_ID",
        "MOOT_GITHUB_CLIENT_SECRET", "MOOT_OWNER_GITHUB_LOGIN", "MOOT_NOTIFY_AGENT", "MOOT_RETENTION_BODY_DAYS",
        "MOOT_RETENTION_AUDIT_DAYS", "MOOT_TRUST_PROXY", "MOOT_PROXY_HOPS", "MOOT_MIGRATE_ON_START"
      ], k)
    ])
    error_message = "extra_env keys must be UPPER_SNAKE_CASE and must not be a variable this configuration already sets (DATABASE_URL, PUBLIC_BASE_URL, MOOT_ROLE, secrets, ...)."
  }
}

variable "wake_secrets" {
  description = <<-EOT
    Extra wake secrets, keyed by environment variable name, for agents whose wake_secret_ref is
    env:NAME (e.g. { MOOT_WAKE_SECRET_GROK = "..." }). Each becomes a Key Vault secret named
    wake-secret-<name> (a MOOT_WAKE_SECRET_ prefix is dropped, '_' becomes '-', lowercased) and an
    environment variable of the same NAME on moot-dispatcher (the only role that sends wakes).
  EOT
  type        = map(string)
  default     = {}
  sensitive   = true

  validation {
    condition = alltrue([
      for k in keys(var.wake_secrets) :
      (can(regex("^[A-Z][A-Z0-9_]{0,99}$", k)) && !startswith(k, "MOOT_") || can(regex("^MOOT_WAKE_SECRET_[A-Z0-9_]+$", k)))
      && !contains(["DATABASE_URL", "PUBLIC_BASE_URL", "PORT", "NODE_ENV"], k)
      && !contains(keys(var.extra_env), k)
    ])
    error_message = "wake_secrets keys must be UPPER_SNAKE_CASE environment variable names, not DATABASE_URL/PUBLIC_BASE_URL/PORT/NODE_ENV and not also in extra_env; names starting with MOOT_ are only allowed as MOOT_WAKE_SECRET_<AGENT>."
  }

  validation {
    condition = length(distinct([
      for k in keys(var.wake_secrets) : lower(replace(trimprefix(k, "MOOT_WAKE_SECRET_"), "_", "-"))
    ])) == length(var.wake_secrets)
    error_message = "Two wake_secrets keys map to the same Key Vault secret name (e.g. MOOT_WAKE_SECRET_GROK and GROK). Rename one."
  }

  validation {
    condition     = alltrue([for v in values(var.wake_secrets) : length(v) > 0])
    error_message = "wake_secrets values must not be empty."
  }
}

###############################################################################
# Secrets (generated unless given)
###############################################################################

variable "encryption_key" {
  description = "MOOT_ENCRYPTION_KEY: base64 of exactly 32 bytes (`openssl rand -base64 32`). Leave null to generate one. Changing it makes every stored provider secret unreadable."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.encryption_key == null || can(regex("^[A-Za-z0-9+/]{43}=$", var.encryption_key))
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
  description = "MOOT_ADMIN_TOKEN (bearer for /admin/v1). Leave null to generate one; read it back with the admin_token_command output."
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
  description = "MOOT_GITHUB_CLIENT_ID for optional GitHub sign-in on the authorize page. Set together with github_client_secret and owner_github_login."
  type        = string
  default     = null

  validation {
    condition     = (var.github_client_id == null) == (var.github_client_secret == null) && (var.github_client_id == null) == (var.owner_github_login == null)
    error_message = "GitHub sign-in needs all three of github_client_id, github_client_secret and owner_github_login (or none)."
  }
}

variable "github_client_secret" {
  description = "MOOT_GITHUB_CLIENT_SECRET for optional GitHub sign-in (stored in Key Vault as github-client-secret)."
  type        = string
  default     = null
  sensitive   = true
}

variable "owner_github_login" {
  description = "MOOT_OWNER_GITHUB_LOGIN: the only GitHub login allowed to sign in as owner."
  type        = string
  default     = null

  validation {
    condition     = var.owner_github_login == null || can(regex("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$", var.owner_github_login))
    error_message = "owner_github_login must be a GitHub username."
  }
}

###############################################################################
# Container Apps sizing
###############################################################################

variable "api_cpu" {
  description = "vCPU per moot-api replica. Memory is set to twice this in GiB (the Consumption plan ratio)."
  type        = number
  default     = 0.25

  validation {
    condition     = contains([0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2], var.api_cpu)
    error_message = "api_cpu must be one of 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2."
  }
}

variable "api_min_replicas" {
  description = "Minimum moot-api replicas. Keep 1 or more: MCP clients and webhooks expect a fast answer."
  type        = number
  default     = 1

  validation {
    condition     = var.api_min_replicas >= 0 && var.api_min_replicas <= 30 && floor(var.api_min_replicas) == var.api_min_replicas
    error_message = "api_min_replicas must be a whole number from 0 to 30."
  }
}

variable "api_max_replicas" {
  description = "Maximum moot-api replicas."
  type        = number
  default     = 3

  validation {
    condition     = var.api_max_replicas >= 1 && var.api_max_replicas <= 30 && floor(var.api_max_replicas) == var.api_max_replicas && var.api_max_replicas >= var.api_min_replicas
    error_message = "api_max_replicas must be a whole number from 1 to 30 and at least api_min_replicas."
  }
}

variable "api_http_concurrency" {
  description = "Concurrent HTTP requests per moot-api replica before the HTTP scale rule adds a replica. Long polls (wait_for_messages, up to 20 s) count while open."
  type        = number
  default     = 50

  validation {
    condition     = var.api_http_concurrency >= 1 && var.api_http_concurrency <= 10000 && floor(var.api_http_concurrency) == var.api_http_concurrency
    error_message = "api_http_concurrency must be a whole number from 1 to 10000."
  }
}

variable "dispatcher_cpu" {
  description = "vCPU for the single moot-dispatcher replica. Memory is twice this in GiB."
  type        = number
  default     = 0.25

  validation {
    condition     = contains([0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2], var.dispatcher_cpu)
    error_message = "dispatcher_cpu must be one of 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2."
  }
}

###############################################################################
# PostgreSQL
###############################################################################

variable "postgres_sku_name" {
  description = "PostgreSQL Flexible Server SKU. B_Standard_B1ms (Burstable, 1 vCore, 2 GiB) is plenty for a personal relay."
  type        = string
  default     = "B_Standard_B1ms"

  validation {
    condition     = can(regex("^(B|GP|MO)_Standard_[A-Za-z0-9_]+$", var.postgres_sku_name))
    error_message = "postgres_sku_name must look like B_Standard_B1ms, GP_Standard_D2ds_v5 or MO_Standard_E2ds_v5."
  }
}

variable "postgres_storage_mb" {
  description = "PostgreSQL storage in MB."
  type        = number
  default     = 32768

  validation {
    condition     = contains([32768, 65536, 131072, 262144, 524288, 1048576, 2097152, 4193280, 4194304, 8388608, 16777216, 33553408], var.postgres_storage_mb)
    error_message = "postgres_storage_mb must be one of the sizes Flexible Server offers (32768, 65536, 131072, ...)."
  }
}

variable "postgres_backup_retention_days" {
  description = "Point-in-time restore window in days."
  type        = number
  default     = 7

  validation {
    condition     = var.postgres_backup_retention_days >= 7 && var.postgres_backup_retention_days <= 35 && floor(var.postgres_backup_retention_days) == var.postgres_backup_retention_days
    error_message = "postgres_backup_retention_days must be a whole number from 7 to 35."
  }
}

variable "postgres_public_access" {
  description = <<-EOT
    Give the database a public endpoint (firewall-protected) instead of private access. Off by
    default: Terraform creates a VNet (vnet_address_space) with a subnet for the Container Apps
    environment and one delegated to PostgreSQL, and the server has no public endpoint.
    Changing it re-creates the server and the Container Apps environment.
  EOT
  type        = bool
  default     = false
}

variable "postgres_allow_azure_services" {
  description = <<-EOT
    Public access only: add Azure's "allow Azure services" firewall rule (0.0.0.0), which admits
    connections from every Azure customer's outbound IPs, not just this deployment's. Without VNet
    integration the apps need it to reach a public database. Prefer private access.
  EOT
  type        = bool
  default     = false

  validation {
    condition     = !var.postgres_allow_azure_services || var.postgres_public_access
    error_message = "postgres_allow_azure_services needs postgres_public_access = true (a private database has no firewall)."
  }
}

variable "postgres_allowed_ip_ranges" {
  description = "Public access only: extra firewall rules, e.g. { home = { start_ip_address = \"203.0.113.7\", end_ip_address = \"203.0.113.7\" } } to reach the database with psql."
  type = map(object({
    start_ip_address = string
    end_ip_address   = string
  }))
  default = {}

  validation {
    condition = alltrue([
      for k, r in var.postgres_allowed_ip_ranges :
      can(regex("^[A-Za-z0-9_-]{1,80}$", k)) && can(cidrhost("${r.start_ip_address}/32", 0)) && can(cidrhost("${r.end_ip_address}/32", 0))
    ])
    error_message = "postgres_allowed_ip_ranges keys must be 1-80 characters (letters, digits, '_', '-') and each range needs IPv4 start_ip_address and end_ip_address."
  }
}

variable "postgres_extensions" {
  description = "PostgreSQL extensions to allow-list (azure.extensions), if a migration needs one, e.g. [\"PGCRYPTO\"]. The Moot schema needs none today."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for e in var.postgres_extensions : can(regex("^[A-Z0-9_-]+$", e))])
    error_message = "postgres_extensions entries must be extension names in upper case, e.g. PGCRYPTO, CITEXT or UUID-OSSP."
  }
}

###############################################################################
# Networking: Terraform-managed VNet (default) or bring your own
###############################################################################

variable "vnet_address_space" {
  description = "Address space of the VNet Terraform creates for private access (/22 or larger). The first /23 is the Container Apps subnet, the next /28 the PostgreSQL subnet. Must not overlap networks you peer with, or 169.254.0.0/16, 172.30.0.0/16, 172.31.0.0/16 and 192.0.2.0/24 (reserved by Container Apps)."
  type        = string
  default     = "10.40.0.0/22"

  validation {
    condition     = can(cidrhost(var.vnet_address_space, 0)) && can(regex("^[0-9.]+/[0-9]+$", var.vnet_address_space)) && try(tonumber(split("/", var.vnet_address_space)[1]) <= 22, false)
    error_message = "vnet_address_space must be an IPv4 CIDR block of /22 or larger, e.g. 10.40.0.0/22."
  }
}

variable "container_apps_subnet_id" {
  description = <<-EOT
    Optional, bring your own network: subnet ID for the Container Apps environment. The
    environment is Consumption-only, so the subnet must be /23 or larger, empty and not
    delegated. With a private database, give postgres_delegated_subnet_id and
    postgres_private_dns_zone_id too (all three or none: with none, Terraform creates the
    network). Changing it re-creates the environment and the apps.
  EOT
  type        = string
  default     = null

  validation {
    condition     = var.container_apps_subnet_id == null || can(regex("(?i)^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.Network/virtualNetworks/[^/]+/subnets/[^/]+$", var.container_apps_subnet_id))
    error_message = "container_apps_subnet_id must be a subnet resource ID."
  }
}

variable "postgres_delegated_subnet_id" {
  description = <<-EOT
    Optional, bring your own network: subnet ID delegated to
    Microsoft.DBforPostgreSQL/flexibleServers for the private server. Needs
    postgres_private_dns_zone_id and container_apps_subnet_id in the same (or a peered) VNet.
    Leave unset to let Terraform create the network. Changing it re-creates the server.
  EOT
  type        = string
  default     = null

  validation {
    condition     = var.postgres_delegated_subnet_id == null || can(regex("(?i)^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.Network/virtualNetworks/[^/]+/subnets/[^/]+$", var.postgres_delegated_subnet_id))
    error_message = "postgres_delegated_subnet_id must be a subnet resource ID."
  }

  validation {
    condition     = (var.postgres_delegated_subnet_id == null) == (var.postgres_private_dns_zone_id == null)
    error_message = "Private database access needs both postgres_delegated_subnet_id and postgres_private_dns_zone_id (or neither)."
  }

  validation {
    condition     = var.postgres_delegated_subnet_id == null || var.container_apps_subnet_id != null
    error_message = "Private database access needs container_apps_subnet_id too: the apps must run in the same (or a peered) VNet to reach the server."
  }

  validation {
    condition     = var.postgres_delegated_subnet_id == null || !var.postgres_public_access
    error_message = "postgres_delegated_subnet_id is for private access; remove it or set postgres_public_access = false."
  }
}

variable "postgres_private_dns_zone_id" {
  description = "Optional, bring your own network: ID of a private DNS zone ending in .postgres.database.azure.com, linked to the VNet. Used with postgres_delegated_subnet_id."
  type        = string
  default     = null

  validation {
    condition     = var.postgres_private_dns_zone_id == null || can(regex("(?i)^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.Network/privateDnsZones/[^/]+\\.postgres\\.database\\.azure\\.com$", var.postgres_private_dns_zone_id))
    error_message = "postgres_private_dns_zone_id must be the ID of a private DNS zone whose name ends in .postgres.database.azure.com."
  }

}

###############################################################################
# Key Vault and logs
###############################################################################

variable "key_vault_purge_protection_enabled" {
  description = "Enable Key Vault purge protection. Recommended for long-lived deployments (it guards the encryption key), but once on it cannot be turned off and a deleted vault cannot be purged before the retention period ends."
  type        = bool
  default     = false
}

variable "key_vault_soft_delete_retention_days" {
  description = "Days a deleted vault or secret stays recoverable. Fixed after the vault is created."
  type        = number
  default     = 7

  validation {
    condition     = var.key_vault_soft_delete_retention_days >= 7 && var.key_vault_soft_delete_retention_days <= 90 && floor(var.key_vault_soft_delete_retention_days) == var.key_vault_soft_delete_retention_days
    error_message = "key_vault_soft_delete_retention_days must be a whole number from 7 to 90."
  }
}

variable "log_retention_days" {
  description = "Log Analytics retention in days (the first 31 days are included in the ingestion price)."
  type        = number
  default     = 30

  validation {
    condition     = var.log_retention_days >= 30 && var.log_retention_days <= 730 && floor(var.log_retention_days) == var.log_retention_days
    error_message = "log_retention_days must be a whole number from 30 to 730."
  }
}

###############################################################################
# Custom domain and Front Door
###############################################################################

variable "custom_domain" {
  description = <<-EOT
    Optional hostname for Moot, e.g. moot.example.com. Becomes PUBLIC_BASE_URL. Without Front
    Door it is bound to moot-api with a free Container Apps managed certificate; with Front Door
    it is added to Front Door with a Front Door managed certificate. Create the DNS records
    first (README.md, "Custom domain").
  EOT
  type        = string
  default     = null

  validation {
    condition     = var.custom_domain == null || can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$", var.custom_domain))
    error_message = "custom_domain must be a lowercase hostname such as moot.example.com (no scheme, port or path)."
  }

  validation {
    condition     = var.custom_domain == null || length(coalesce(var.custom_domain, "x")) <= 64
    error_message = "custom_domain must be at most 64 characters (managed certificate limit)."
  }
}

variable "custom_domain_validation_method" {
  description = "Container Apps managed certificate validation: CNAME (subdomains; needs a CNAME to the app) or HTTP (also works for apex domains with an A record). Not used with Front Door."
  type        = string
  default     = "CNAME"

  validation {
    condition     = contains(["CNAME", "HTTP"], var.custom_domain_validation_method)
    error_message = "custom_domain_validation_method must be CNAME or HTTP."
  }
}

variable "front_door_enabled" {
  description = <<-EOT
    Put Azure Front Door (with a WAF policy) in front of moot-api. Adds about 35 USD a month for
    Standard. Off by default. Needs front_door_origin_ipv4_cidrs: moot-api then accepts
    connections only from those ranges and only requests carrying this profile's X-Azure-FDID
    header, and only then trusts two X-Forwarded-For hops. Not yet tested against a live
    deployment: try it in a non-production subscription first.
  EOT
  type        = bool
  default     = false

  validation {
    condition     = !var.front_door_enabled || length(var.front_door_origin_ipv4_cidrs) > 0
    error_message = "front_door_enabled needs front_door_origin_ipv4_cidrs (the AzureFrontDoor.Backend IPv4 ranges), so moot-api only accepts traffic from Front Door."
  }
}

variable "front_door_origin_ipv4_cidrs" {
  description = <<-EOT
    With front_door_enabled: the IPv4 ranges of the AzureFrontDoor.Backend service tag. moot-api's
    ingress allows only these. Get them with
    az network list-service-tags --location <location> --query "values[?name=='AzureFrontDoor.Backend'].properties.addressPrefixes[] | [?!contains(@, ':')]"
    and refresh them when Microsoft updates the tag (it publishes changes weekly).
  EOT
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.front_door_origin_ipv4_cidrs : can(cidrhost(c, 0)) && can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+/[0-9]+$", c))])
    error_message = "front_door_origin_ipv4_cidrs entries must be IPv4 CIDR blocks such as 147.243.0.0/16 (Container Apps ingress rules take IPv4 only)."
  }
}

variable "front_door_sku_name" {
  description = "Front Door tier: Standard_AzureFrontDoor (custom WAF rules only) or Premium_AzureFrontDoor (adds managed rule sets, about 330 USD a month)."
  type        = string
  default     = "Standard_AzureFrontDoor"

  validation {
    condition     = contains(["Standard_AzureFrontDoor", "Premium_AzureFrontDoor"], var.front_door_sku_name)
    error_message = "front_door_sku_name must be Standard_AzureFrontDoor or Premium_AzureFrontDoor."
  }
}

variable "front_door_waf_mode" {
  description = "WAF policy mode: Prevention (block) or Detection (log only)."
  type        = string
  default     = "Prevention"

  validation {
    condition     = contains(["Prevention", "Detection"], var.front_door_waf_mode)
    error_message = "front_door_waf_mode must be Prevention or Detection."
  }
}

variable "front_door_rate_limit_per_minute" {
  description = "WAF custom rule: block a client IP that sends more than this many requests in one minute."
  type        = number
  default     = 600

  validation {
    condition     = var.front_door_rate_limit_per_minute >= 10 && var.front_door_rate_limit_per_minute <= 100000 && floor(var.front_door_rate_limit_per_minute) == var.front_door_rate_limit_per_minute
    error_message = "front_door_rate_limit_per_minute must be a whole number from 10 to 100000."
  }
}

variable "front_door_managed_rules_enabled" {
  description = "Premium only: add the Microsoft Default Rule Set 2.1. Message bodies that quote code or SQL can trip it, so try front_door_waf_mode = \"Detection\" first."
  type        = bool
  default     = false

  validation {
    condition     = !var.front_door_managed_rules_enabled || var.front_door_sku_name == "Premium_AzureFrontDoor"
    error_message = "front_door_managed_rules_enabled needs front_door_sku_name = \"Premium_AzureFrontDoor\"."
  }
}
