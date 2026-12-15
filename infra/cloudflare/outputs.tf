output "public_base_url" {
  description = "PUBLIC_BASE_URL given to the Worker (custom domain, else the workers.dev URL)."
  value       = local.public_base_url
}

output "mcp_url" {
  description = "MCP endpoint (Streamable HTTP) to give to agents."
  value       = "${local.public_base_url}/mcp"
}

output "rest_base_url" {
  description = "Base URL of the REST mirror (/v1)."
  value       = "${local.public_base_url}/v1"
}

output "workers_dev_url" {
  description = "The Worker's workers.dev URL (null when workers.dev is off or workers_dev_subdomain is not set)."
  value       = var.workers_dev_enabled ? local.workers_dev_url : null
}

output "worker_name" {
  description = "Worker script name (for `wrangler tail <name>` and the dashboard)."
  value       = cloudflare_workers_script.moot.script_name
}

output "hyperdrive_id" {
  description = "Hyperdrive configuration ID bound as HYPERDRIVE."
  value       = cloudflare_hyperdrive_config.moot.id
}

output "admin_token" {
  description = "MOOT_ADMIN_TOKEN (bearer for /admin/v1). Read it with: terraform output -raw admin_token"
  value       = local.secrets.admin_token
  sensitive   = true
}

output "owner_secret" {
  description = "MOOT_OWNER_SECRET (owner password on the OAuth authorize page). Read it with: terraform output -raw owner_secret"
  value       = local.secrets.owner_secret
  sensitive   = true
}

output "encryption_key" {
  description = "MOOT_ENCRYPTION_KEY. Keep a copy: another deployment sharing this database (e.g. the Azure one) must use the same key."
  value       = local.secrets.encryption_key
  sensitive   = true
}

output "admin_token_command" {
  description = "Prints MOOT_ADMIN_TOKEN."
  value       = "terraform output -raw admin_token"
}

output "bootstrap_command" {
  description = "Creates agents, credentials and ingest sources from a seed file with the moot CLI (contracts/config.md). Run from the repository root after `npm ci && npm run build`."
  value       = "MOOT_URL=${local.public_base_url} MOOT_ADMIN_TOKEN=\"$(terraform -chdir=infra/cloudflare output -raw admin_token)\" npx moot admin apply -f moot.seed.json"
}

output "email_relay_address" {
  description = "Address routed to the email relay (null when the relay is off)."
  value       = var.email_relay_enabled ? module.email_relay[0].address : null
}

output "rate_limit_expression" {
  description = "Expression of the optional rate-limiting rule (null when off)."
  value       = var.rate_limit_enabled ? local.rate_limit_expression : null
}
