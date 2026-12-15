locals {
  # The app reports the verification ID once it exists (marked sensitive by the
  # provider, but it is published in DNS); before that, use the environment's.
  custom_domain_verification_id = try(
    nonsensitive(azurerm_container_app.api[0].custom_domain_verification_id),
    azurerm_container_app_environment.this.custom_domain_verification_id,
  )
}

output "public_base_url" {
  description = "PUBLIC_BASE_URL given to both apps (custom domain, else Front Door endpoint, else the api app's default hostname)."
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

output "api_default_url" {
  description = "The api app's own *.azurecontainerapps.io URL (works before any custom domain is set up)."
  value       = "https://${local.api_default_fqdn}"
}

output "resource_group_name" {
  description = "Resource group holding every resource."
  value       = azurerm_resource_group.this.name
}

output "container_app_names" {
  description = "Names of the api and dispatcher Container Apps."
  value = {
    api        = local.names.api
    dispatcher = local.names.dispatcher
  }
}

output "container_app_environment_name" {
  description = "Container Apps environment name."
  value       = azurerm_container_app_environment.this.name
}

output "key_vault_name" {
  description = "Key Vault holding database-url, encryption-key, session-secret, admin-token, owner-secret and any wake-secret-*."
  value       = azurerm_key_vault.this.name
}

output "acr_login_server" {
  description = "Login server of the container registry."
  value       = azurerm_container_registry.this.login_server
}

output "acr_name" {
  description = "Name of the container registry."
  value       = azurerm_container_registry.this.name
}

output "image" {
  description = "Image reference both apps run."
  value       = local.image
}

output "acr_build_command" {
  description = "Builds the image in the registry with ACR Tasks. Run from the repository root."
  value       = "az acr build --registry ${azurerm_container_registry.this.name} --image moot:${var.image_tag} --file deploy/docker/Dockerfile ."
}

output "admin_token_command" {
  description = "Prints MOOT_ADMIN_TOKEN from Key Vault."
  value       = "az keyvault secret show --vault-name ${azurerm_key_vault.this.name} --name admin-token --query value -o tsv"
}

output "owner_secret_command" {
  description = "Prints MOOT_OWNER_SECRET (authorize page password) from Key Vault."
  value       = "az keyvault secret show --vault-name ${azurerm_key_vault.this.name} --name owner-secret --query value -o tsv"
}

output "postgres_fqdn" {
  description = "PostgreSQL server hostname (database moot, TLS required)."
  value       = azurerm_postgresql_flexible_server.this.fqdn
}

output "custom_domain_dns_records" {
  description = "DNS records to create for custom_domain (null when no custom domain is set)."
  value = var.custom_domain == null ? null : (
    var.front_door_enabled ? {
      cname = {
        name  = var.custom_domain
        value = one(azurerm_cdn_frontdoor_endpoint.this[*].host_name)
        note  = "Apex domains: use an ALIAS/ANAME (or Azure DNS alias) record instead of a CNAME."
      }
      txt = {
        name  = "_dnsauth.${var.custom_domain}"
        value = one(azurerm_cdn_frontdoor_custom_domain.this[*].validation_token)
        note  = "Front Door domain validation. The token is known after the apply that adds the domain."
      }
      } : {
      cname = {
        name  = var.custom_domain
        value = local.api_default_fqdn
        note  = "Apex domains: use HTTP validation and an A record to the environment's static IP (container_app_environment_static_ip) instead."
      }
      txt = {
        name  = "asuid.${var.custom_domain}"
        value = local.custom_domain_verification_id
        note  = "Container Apps domain verification."
      }
    }
  )
}

output "custom_domain_verification_id" {
  description = "Value for the asuid.<custom domain> TXT record when binding a custom domain to moot-api (not secret: it is published in DNS)."
  value       = local.custom_domain_verification_id
}

output "container_app_environment_static_ip" {
  description = "Static inbound IP of the Container Apps environment (for an apex-domain A record)."
  value       = azurerm_container_app_environment.this.static_ip_address
}

output "custom_domain_bind_command" {
  description = "Run once after the apply that adds custom_domain (without Front Door): binds the managed certificate to the hostname."
  value = local.aca_custom_domain && var.deploy_apps ? join(" ", [
    "az containerapp hostname bind",
    "--resource-group ${azurerm_resource_group.this.name}",
    "--name ${local.names.api}",
    "--environment ${azurerm_container_app_environment.this.name}",
    "--hostname ${var.custom_domain}",
    "--certificate ${azurerm_container_app_environment_managed_certificate.api[0].id}",
  ]) : null
}

output "front_door_endpoint_hostname" {
  description = "Front Door endpoint hostname (null when Front Door is off)."
  value       = one(azurerm_cdn_frontdoor_endpoint.this[*].host_name)
}
