# Offline tests: `terraform test` runs these against a mocked azurerm provider
# (no Azure credentials, nothing is created). The random provider is real.

mock_provider "azurerm" {
  # The real provider still validates arguments (resource IDs, UUIDs), so the
  # mocked computed values below are shaped like real ones.
  mock_data "azurerm_client_config" {
    defaults = {
      tenant_id       = "00000000-0000-0000-0000-000000000001"
      object_id       = "00000000-0000-0000-0000-000000000002"
      subscription_id = "00000000-0000-0000-0000-000000000003"
    }
  }

  mock_resource "azurerm_resource_group" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot"
    }
  }

  mock_resource "azurerm_log_analytics_workspace" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.OperationalInsights/workspaces/log-moot-test01"
    }
  }

  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-moot"
      principal_id = "00000000-0000-0000-0000-000000000004"
      client_id    = "00000000-0000-0000-0000-000000000005"
    }
  }

  mock_resource "azurerm_container_registry" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.ContainerRegistry/registries/acrmoottest01"
      login_server = "acrmoottest01.azurecr.io"
    }
  }

  mock_resource "azurerm_key_vault" {
    defaults = {
      id        = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.KeyVault/vaults/kv-moot-test01"
      vault_uri = "https://kv-moot-test01.vault.azure.net/"
    }
  }

  mock_resource "azurerm_key_vault_secret" {
    defaults = {
      id                      = "https://kv-moot-test01.vault.azure.net/secrets/mock/0123456789abcdef0123456789abcdef"
      versionless_id          = "https://kv-moot-test01.vault.azure.net/secrets/mock"
      resource_id             = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.KeyVault/vaults/kv-moot-test01/secrets/mock/versions/0123456789abcdef0123456789abcdef"
      resource_versionless_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.KeyVault/vaults/kv-moot-test01/secrets/mock"
    }
  }

  mock_resource "azurerm_postgresql_flexible_server" {
    defaults = {
      id   = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.DBforPostgreSQL/flexibleServers/psql-moot-test01"
      fqdn = "psql-moot-test01.postgres.database.azure.com"
    }
  }

  mock_resource "azurerm_postgresql_flexible_server_database" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.DBforPostgreSQL/flexibleServers/psql-moot-test01/databases/moot"
    }
  }

  mock_resource "azurerm_container_app_environment" {
    defaults = {
      id                            = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.App/managedEnvironments/cae-moot"
      default_domain                = "happy-sky-1234abcd.eastus2.azurecontainerapps.io"
      custom_domain_verification_id = "ENV-VERIFICATION-ID"
      static_ip_address             = "20.1.2.3"
    }
  }

  mock_resource "azurerm_container_app" {
    defaults = {
      id                            = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.App/containerApps/moot-api"
      custom_domain_verification_id = "APP-VERIFICATION-ID"
    }
  }

  mock_resource "azurerm_container_app_environment_managed_certificate" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.App/managedEnvironments/cae-moot/managedCertificates/mc-moot-api"
    }
  }

  mock_resource "azurerm_cdn_frontdoor_profile" {
    defaults = {
      id            = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Cdn/profiles/afd-moot-test01"
      resource_guid = "0f8c3b52-6d1e-4a7b-9c2d-1e2f3a4b5c6d"
    }
  }

  mock_resource "azurerm_virtual_network" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Network/virtualNetworks/vnet-moot"
    }
  }

  mock_resource "azurerm_subnet" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Network/virtualNetworks/vnet-moot/subnets/snet-mock"
    }
  }

  mock_resource "azurerm_private_dns_zone" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Network/privateDnsZones/psql-moot-test01.private.postgres.database.azure.com"
    }
  }

  mock_resource "azurerm_private_dns_zone_virtual_network_link" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Network/privateDnsZones/psql-moot-test01.private.postgres.database.azure.com/virtualNetworkLinks/vnet-moot"
    }
  }

  mock_resource "azurerm_container_app_job" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.App/jobs/moot-migrate"
    }
  }

  mock_resource "azurerm_cdn_frontdoor_endpoint" {
    defaults = {
      id        = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Cdn/profiles/afd-moot-test01/afdEndpoints/moot-test01"
      host_name = "moot-test01-abcdef.z01.azurefd.net"
    }
  }

  mock_resource "azurerm_cdn_frontdoor_origin_group" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Cdn/profiles/afd-moot-test01/originGroups/moot-api"
    }
  }

  mock_resource "azurerm_cdn_frontdoor_origin" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Cdn/profiles/afd-moot-test01/originGroups/moot-api/origins/moot-api"
    }
  }

  mock_resource "azurerm_cdn_frontdoor_custom_domain" {
    defaults = {
      id               = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Cdn/profiles/afd-moot-test01/customDomains/moot-example-com"
      validation_token = "FD-VALIDATION-TOKEN"
    }
  }

  mock_resource "azurerm_cdn_frontdoor_route" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Cdn/profiles/afd-moot-test01/afdEndpoints/moot-test01/routes/moot-api"
    }
  }

  mock_resource "azurerm_cdn_frontdoor_firewall_policy" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-moot/providers/Microsoft.Network/frontDoorWebApplicationFirewallPolicies/wafmoottest01"
    }
  }
}

variables {
  subscription_id = "00000000-0000-0000-0000-000000000003"
  name_suffix     = "test01"
}

run "defaults" {
  command = apply

  assert {
    condition     = azurerm_resource_group.this.name == "rg-moot" && azurerm_resource_group.this.location == "eastus2"
    error_message = "Unexpected resource group name or region."
  }

  assert {
    condition     = length(azurerm_container_app.api) == 1 && length(azurerm_container_app.dispatcher) == 1
    error_message = "Both apps should be created by default."
  }

  assert {
    condition     = azurerm_container_app.api[0].name == "moot-api" && azurerm_container_app.dispatcher[0].name == "moot-dispatcher"
    error_message = "App names must be moot-api and moot-dispatcher."
  }

  assert {
    condition     = output.public_base_url == "https://moot-api.happy-sky-1234abcd.eastus2.azurecontainerapps.io"
    error_message = "PUBLIC_BASE_URL should be the api app's default hostname."
  }

  assert {
    condition     = output.mcp_url == "${output.public_base_url}/mcp" && output.rest_base_url == "${output.public_base_url}/v1"
    error_message = "MCP and REST URLs are derived from PUBLIC_BASE_URL."
  }

  assert {
    condition     = output.image == "acrmoottest01.azurecr.io/moot:latest"
    error_message = "Default image should come from the registry created here."
  }

  assert {
    condition     = output.acr_build_command == "az acr build --registry acrmoot${var.name_suffix} --image moot:latest --build-arg MOOT_COMMIT=$(git rev-parse HEAD) --file deploy/docker/Dockerfile ."
    error_message = "acr_build_command is wrong."
  }

  assert {
    condition     = output.admin_token_command == "az keyvault secret show --vault-name kv-moot-test01 --name admin-token --query value -o tsv"
    error_message = "admin_token_command is wrong."
  }

  # api app: ingress, scale, probes, env
  assert {
    condition = (
      azurerm_container_app.api[0].ingress[0].external_enabled &&
      azurerm_container_app.api[0].ingress[0].target_port == 8080 &&
      azurerm_container_app.api[0].template[0].min_replicas == 1 &&
      azurerm_container_app.api[0].template[0].max_replicas == 3 &&
      length(azurerm_container_app.api[0].template[0].http_scale_rule) == 1
    )
    error_message = "api ingress or scale settings are wrong."
  }

  assert {
    condition = (
      azurerm_container_app.api[0].template[0].container[0].liveness_probe[0].path == "/healthz" &&
      azurerm_container_app.api[0].template[0].container[0].readiness_probe[0].path == "/readyz"
    )
    error_message = "api probes must use /healthz (liveness) and /readyz (readiness)."
  }

  assert {
    condition = (
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_ROLE"] == "api" &&
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_TRUST_PROXY"] == "true" &&
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.value if e.value != null }["PUBLIC_BASE_URL"] == output.public_base_url
    )
    error_message = "api env must have MOOT_ROLE=api, MOOT_TRUST_PROXY=true and PUBLIC_BASE_URL."
  }

  assert {
    condition = (
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.secret_name if e.secret_name != null } == {
        DATABASE_URL        = "database-url-api"
        MOOT_ENCRYPTION_KEY = "encryption-key"
        MOOT_SESSION_SECRET = "session-secret"
        MOOT_ADMIN_TOKEN    = "admin-token"
        MOOT_OWNER_SECRET   = "owner-secret"
      }
    )
    error_message = "api secret env vars are wrong."
  }

  assert {
    condition = (
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_MIGRATE_ON_START"] == "false" &&
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_PROXY_HOPS"] == "1" &&
      !contains([for e in azurerm_container_app.api[0].template[0].container[0].env : e.name], "MOOT_FRONT_DOOR_ID") &&
      length(azurerm_container_app.api[0].ingress[0].ip_security_restriction) == 0
    )
    error_message = "Without Front Door the api trusts one proxy hop, has no Front Door check or IP restriction, and does not migrate."
  }

  # identities: one per role, each used only by its own workload
  assert {
    condition = (
      toset(keys(azurerm_user_assigned_identity.this)) == toset(["api", "dispatcher", "migrate"]) &&
      azurerm_user_assigned_identity.this["api"].name == "id-moot-api" &&
      azurerm_user_assigned_identity.this["dispatcher"].name == "id-moot-dispatcher" &&
      azurerm_user_assigned_identity.this["migrate"].name == "id-moot-migrate" &&
      length(azurerm_role_assignment.acr_pull) == 3
    )
    error_message = "Expected one identity per role, each with AcrPull."
  }

  assert {
    condition = (
      alltrue([for s in azurerm_container_app.api[0].secret : s.key_vault_secret_id != null && s.identity == azurerm_user_assigned_identity.this["api"].id]) &&
      azurerm_container_app.api[0].registry[0].identity == azurerm_user_assigned_identity.this["api"].id &&
      azurerm_container_app.api[0].identity[0].identity_ids == toset([azurerm_user_assigned_identity.this["api"].id])
    )
    error_message = "The api app must use its own identity for Key Vault references and registry pulls."
  }

  # Key Vault access: per secret, per role, never vault-wide
  assert {
    condition = toset(keys(azurerm_role_assignment.secret_reader)) == toset([
      "api/database-url-api", "api/encryption-key", "api/session-secret", "api/admin-token", "api/owner-secret",
      "dispatcher/database-url-dispatcher", "dispatcher/encryption-key",
      "migrate/database-url-migrator", "migrate/postgres-admin-url", "migrate/database-url-api", "migrate/database-url-dispatcher",
    ])
    error_message = "Each role must be able to read exactly its own secrets."
  }

  assert {
    condition = alltrue([
      for k, a in azurerm_role_assignment.secret_reader :
      a.role_definition_name == "Key Vault Secrets User" &&
      a.scope == azurerm_key_vault_secret.core[split("/", k)[1]].resource_versionless_id &&
      a.scope != azurerm_key_vault.this.id
    ])
    error_message = "Secret access must be Key Vault Secrets User scoped to the individual secret."
  }

  # dispatcher app
  assert {
    condition = (
      length(azurerm_container_app.dispatcher[0].ingress) == 0 &&
      azurerm_container_app.dispatcher[0].template[0].min_replicas == 1 &&
      azurerm_container_app.dispatcher[0].template[0].max_replicas == 1
    )
    error_message = "dispatcher must have no ingress and exactly one replica."
  }

  assert {
    condition = (
      { for e in azurerm_container_app.dispatcher[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_ROLE"] == "dispatcher" &&
      { for e in azurerm_container_app.dispatcher[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_MIGRATE_ON_START"] == "false"
    )
    error_message = "dispatcher env must have MOOT_ROLE=dispatcher and MOOT_MIGRATE_ON_START=false."
  }

  assert {
    condition = (
      toset([for s in azurerm_container_app.dispatcher[0].secret : s.name]) == toset(["database-url-dispatcher", "encryption-key"]) &&
      alltrue([for s in azurerm_container_app.dispatcher[0].secret : s.identity == azurerm_user_assigned_identity.this["dispatcher"].id]) &&
      azurerm_container_app.dispatcher[0].registry[0].identity == azurerm_user_assigned_identity.this["dispatcher"].id
    )
    error_message = "dispatcher should only get the secrets it needs, through its own identity."
  }

  # migration job
  assert {
    condition = (
      length(azurerm_container_app_job.migrate) == 1 &&
      azurerm_container_app_job.migrate[0].name == "moot-migrate" &&
      azurerm_container_app_job.migrate[0].template[0].container[0].command == tolist(["node", "apps/server/dist/migrate-job.js"]) &&
      azurerm_container_app_job.migrate[0].template[0].container[0].image == output.image &&
      length(azurerm_container_app_job.migrate[0].manual_trigger_config) == 1 &&
      azurerm_container_app_job.migrate[0].registry[0].identity == azurerm_user_assigned_identity.this["migrate"].id
    )
    error_message = "The moot-migrate job must run migrate-job.js on demand with its own identity."
  }

  assert {
    condition = (
      { for e in azurerm_container_app_job.migrate[0].template[0].container[0].env : e.name => e.secret_name if e.secret_name != null } == {
        DATABASE_URL                   = "database-url-migrator"
        MOOT_DB_ADMIN_URL              = "postgres-admin-url"
        MOOT_DB_RUNTIME_URL_API        = "database-url-api"
        MOOT_DB_RUNTIME_URL_DISPATCHER = "database-url-dispatcher"
      } &&
      alltrue([for s in azurerm_container_app_job.migrate[0].secret : s.identity == azurerm_user_assigned_identity.this["migrate"].id])
    )
    error_message = "migration job secret env vars are wrong."
  }

  assert {
    condition     = output.migrate_command == "az containerapp job start --resource-group rg-moot --name moot-migrate"
    error_message = "migrate_command is wrong."
  }

  assert {
    condition     = length(terraform_data.migrate) == 0
    error_message = "By default apply must not run the migration job itself."
  }

  # secrets
  assert {
    condition = toset(keys(azurerm_key_vault_secret.core)) == toset([
      "postgres-admin-url", "database-url-migrator", "database-url-api", "database-url-dispatcher",
      "encryption-key", "session-secret", "admin-token", "owner-secret",
    ])
    error_message = "Unexpected Key Vault secrets."
  }

  assert {
    condition     = length(random_bytes.encryption_key.base64) == 44 && length(azurerm_key_vault_secret.core["encryption-key"].value) == 44
    error_message = "Encryption key must be base64 of 32 bytes."
  }

  assert {
    condition = alltrue([
      for name, login in {
        "postgres-admin-url"      = "mootadmin"
        "database-url-migrator"   = "moot_migrator"
        "database-url-api"        = "moot_api"
        "database-url-dispatcher" = "moot_dispatcher"
      } : can(regex("^postgres://${login}:[A-Za-z0-9]{40}@psql-moot-test01\\.postgres\\.database\\.azure\\.com:5432/moot\\?sslmode=require$", azurerm_key_vault_secret.core[name].value))
    ])
    error_message = "Database URL secrets have the wrong shape."
  }

  assert {
    condition = length(distinct([
      azurerm_key_vault_secret.core["postgres-admin-url"].value, azurerm_key_vault_secret.core["database-url-migrator"].value,
      azurerm_key_vault_secret.core["database-url-api"].value, azurerm_key_vault_secret.core["database-url-dispatcher"].value,
    ])) == 4 && azurerm_postgresql_flexible_server.this.administrator_password == random_password.postgres["admin"].result
    error_message = "Each database role needs its own password."
  }

  assert {
    condition     = azurerm_key_vault.this.rbac_authorization_enabled && azurerm_key_vault.this.name == "kv-moot-test01"
    error_message = "Key Vault must use RBAC authorization."
  }

  # database: private by default, in a Terraform-managed VNet
  assert {
    condition = (
      azurerm_postgresql_flexible_server.this.version == "16" &&
      azurerm_postgresql_flexible_server.this.sku_name == "B_Standard_B1ms" &&
      azurerm_postgresql_flexible_server.this.storage_mb == 32768 &&
      azurerm_postgresql_flexible_server.this.backup_retention_days == 7 &&
      !azurerm_postgresql_flexible_server.this.public_network_access_enabled &&
      azurerm_postgresql_flexible_server.this.delegated_subnet_id == azurerm_subnet.postgres[0].id &&
      azurerm_postgresql_flexible_server.this.private_dns_zone_id == azurerm_private_dns_zone.postgres[0].id
    )
    error_message = "PostgreSQL defaults are wrong (it must be private by default)."
  }

  assert {
    condition = (
      length(azurerm_postgresql_flexible_server_firewall_rule.azure_services) == 0 &&
      length(azurerm_postgresql_flexible_server_firewall_rule.extra) == 0 &&
      azurerm_postgresql_flexible_server_configuration.require_secure_transport.value == "on"
    )
    error_message = "A private database has no firewall rules; TLS stays required."
  }

  assert {
    condition = (
      azurerm_virtual_network.this[0].address_space == toset(["10.40.0.0/22"]) &&
      azurerm_subnet.apps[0].address_prefixes == tolist(["10.40.0.0/23"]) &&
      length(azurerm_subnet.apps[0].delegation) == 0 &&
      azurerm_subnet.postgres[0].address_prefixes == tolist(["10.40.2.0/28"]) &&
      azurerm_subnet.postgres[0].delegation[0].service_delegation[0].name == "Microsoft.DBforPostgreSQL/flexibleServers" &&
      azurerm_private_dns_zone.postgres[0].name == "psql-moot-test01.private.postgres.database.azure.com" &&
      azurerm_private_dns_zone_virtual_network_link.postgres[0].virtual_network_id == azurerm_virtual_network.this[0].id &&
      azurerm_container_app_environment.this.infrastructure_subnet_id == azurerm_subnet.apps[0].id &&
      output.network.postgres_private
    )
    error_message = "Managed VNet, subnets, DNS zone or environment subnet are wrong."
  }

  # optional parts are off
  assert {
    condition     = length(azurerm_cdn_frontdoor_profile.this) == 0 && length(azurerm_container_app_custom_domain.api) == 0 && output.custom_domain_bind_command == null
    error_message = "Front Door and custom domain must be off by default."
  }

  assert {
    condition     = output.custom_domain_verification_id == "APP-VERIFICATION-ID"
    error_message = "Verification ID should come from the api app once it exists."
  }
}

run "infrastructure_only_first_apply" {
  command = apply

  variables {
    deploy_apps = false
  }

  assert {
    condition     = length(azurerm_container_app.api) == 0 && length(azurerm_container_app.dispatcher) == 0 && length(azurerm_container_app_job.migrate) == 0
    error_message = "deploy_apps = false must not create the apps or the migration job."
  }

  assert {
    condition     = length(azurerm_role_assignment.secret_reader) == 11 && length(azurerm_role_assignment.acr_pull) == 3
    error_message = "Registry and Key Vault access must exist before the apps, so it can propagate."
  }

  assert {
    condition     = output.acr_build_command != null && output.public_base_url == "https://moot-api.happy-sky-1234abcd.eastus2.azurecontainerapps.io"
    error_message = "Outputs needed for the image build must be available before the apps exist."
  }

  assert {
    condition     = output.custom_domain_verification_id == "ENV-VERIFICATION-ID"
    error_message = "Before the apps exist, the verification ID comes from the environment."
  }
}

run "custom_domain_on_container_apps" {
  command = apply

  variables {
    custom_domain = "moot.example.com"
  }

  assert {
    condition     = output.public_base_url == "https://moot.example.com"
    error_message = "PUBLIC_BASE_URL should be the custom domain."
  }

  assert {
    condition = (
      length(azurerm_container_app_custom_domain.api) == 1 &&
      azurerm_container_app_environment_managed_certificate.api[0].subject_name == "moot.example.com" &&
      azurerm_container_app_environment_managed_certificate.api[0].domain_control_validation == "CNAME"
    )
    error_message = "Custom domain and managed certificate expected."
  }

  assert {
    condition     = startswith(output.custom_domain_bind_command, "az containerapp hostname bind --resource-group rg-moot --name moot-api")
    error_message = "Bind command expected."
  }

  assert {
    condition = (
      output.custom_domain_dns_records.txt.name == "asuid.moot.example.com" &&
      output.custom_domain_dns_records.txt.value == "APP-VERIFICATION-ID" &&
      output.custom_domain_dns_records.cname.value == "moot-api.happy-sky-1234abcd.eastus2.azurecontainerapps.io"
    )
    error_message = "DNS record instructions are wrong."
  }
}

run "front_door_with_custom_domain" {
  command = apply

  variables {
    front_door_enabled           = true
    front_door_origin_ipv4_cidrs = ["147.243.0.0/16", "13.73.248.8/29"]
    custom_domain                = "moot.example.com"
  }

  assert {
    condition     = output.public_base_url == "https://moot.example.com"
    error_message = "PUBLIC_BASE_URL should be the custom domain."
  }

  assert {
    condition = (
      length(azurerm_cdn_frontdoor_profile.this) == 1 &&
      length(azurerm_cdn_frontdoor_custom_domain_association.this) == 1 &&
      length(azurerm_container_app_custom_domain.api) == 0 &&
      azurerm_cdn_frontdoor_origin.api[0].host_name == "moot-api.happy-sky-1234abcd.eastus2.azurecontainerapps.io"
    )
    error_message = "Front Door should front the api app and own the custom domain."
  }

  assert {
    condition     = length(azurerm_cdn_frontdoor_security_policy.this[0].security_policies[0].firewall[0].association[0].domain) == 2
    error_message = "WAF should cover the endpoint and the custom domain."
  }

  assert {
    condition = (
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_FRONT_DOOR_ID"] == "0f8c3b52-6d1e-4a7b-9c2d-1e2f3a4b5c6d" &&
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_PROXY_HOPS"] == "2"
    )
    error_message = "Behind Front Door the api must check the profile's X-Azure-FDID and trust two hops."
  }

  assert {
    condition = (
      [for r in azurerm_container_app.api[0].ingress[0].ip_security_restriction : r.ip_address_range] == ["147.243.0.0/16", "13.73.248.8/29"] &&
      alltrue([for r in azurerm_container_app.api[0].ingress[0].ip_security_restriction : r.action == "Allow"])
    )
    error_message = "Behind Front Door the api ingress must allow only the Front Door backend ranges."
  }

  assert {
    condition     = length(azurerm_cdn_frontdoor_firewall_policy.this[0].managed_rule) == 0 && azurerm_cdn_frontdoor_firewall_policy.this[0].mode == "Prevention"
    error_message = "Standard WAF has custom rules only."
  }

  assert {
    condition     = output.custom_domain_dns_records.txt.name == "_dnsauth.moot.example.com" && output.custom_domain_dns_records.txt.value == "FD-VALIDATION-TOKEN"
    error_message = "Front Door DNS validation record expected."
  }
}

run "front_door_default_hostname" {
  command = apply

  variables {
    front_door_enabled               = true
    front_door_origin_ipv4_cidrs     = ["147.243.0.0/16"]
    front_door_sku_name              = "Premium_AzureFrontDoor"
    front_door_managed_rules_enabled = true
  }

  assert {
    condition     = output.public_base_url == "https://moot-test01-abcdef.z01.azurefd.net"
    error_message = "PUBLIC_BASE_URL should be the Front Door endpoint."
  }

  assert {
    condition     = length(azurerm_cdn_frontdoor_firewall_policy.this[0].managed_rule) == 1
    error_message = "Premium with managed rules should add the default rule set."
  }
}

run "wake_and_github_secrets" {
  command = apply

  variables {
    wake_secrets = {
      MOOT_WAKE_SECRET_GROK = "grok-wake-secret-value"
      DOT_HOOK_SECRET       = "dot-hook-secret-value"
    }
    github_client_id     = "Iv1.0123456789abcdef"
    github_client_secret = "github-secret-value"
    owner_github_login   = "octocat"
    notify_agent         = "grok"
    extra_env            = { MOOT_WAKE_NO_READ_ALERT_SECONDS = "3600" }
  }

  assert {
    condition     = toset([for s in azurerm_key_vault_secret.wake : s.name]) == toset(["wake-secret-grok", "wake-secret-dot-hook-secret"])
    error_message = "Wake secret Key Vault names are wrong."
  }

  assert {
    condition = (
      { for e in azurerm_container_app.dispatcher[0].template[0].container[0].env : e.name => e.secret_name if e.secret_name != null }["MOOT_WAKE_SECRET_GROK"] == "wake-secret-grok" &&
      { for e in azurerm_container_app.dispatcher[0].template[0].container[0].env : e.name => e.secret_name if e.secret_name != null }["DOT_HOOK_SECRET"] == "wake-secret-dot-hook-secret" &&
      !contains([for e in azurerm_container_app.api[0].template[0].container[0].env : e.name], "MOOT_WAKE_SECRET_GROK") &&
      !contains([for s in azurerm_container_app.api[0].secret : s.name], "wake-secret-grok")
    )
    error_message = "Wake secrets belong on the dispatcher only."
  }

  assert {
    condition = (
      contains(keys(azurerm_role_assignment.secret_reader), "dispatcher/wake-secret-grok") &&
      contains(keys(azurerm_role_assignment.secret_reader), "dispatcher/wake-secret-dot-hook-secret") &&
      contains(keys(azurerm_role_assignment.secret_reader), "api/github-client-secret") &&
      !contains(keys(azurerm_role_assignment.secret_reader), "api/wake-secret-grok") &&
      !contains(keys(azurerm_role_assignment.secret_reader), "dispatcher/github-client-secret")
    )
    error_message = "Wake and GitHub secret access must follow the role that uses them."
  }

  assert {
    condition = (
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.secret_name if e.secret_name != null }["MOOT_GITHUB_CLIENT_SECRET"] == "github-client-secret" &&
      { for e in azurerm_container_app.api[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_OWNER_GITHUB_LOGIN"] == "octocat" &&
      !contains([for s in azurerm_container_app.dispatcher[0].secret : s.name], "github-client-secret")
    )
    error_message = "GitHub sign-in settings belong on the api app only."
  }

  assert {
    condition = (
      { for e in azurerm_container_app.dispatcher[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_NOTIFY_AGENT"] == "grok" &&
      { for e in azurerm_container_app.dispatcher[0].template[0].container[0].env : e.name => e.value if e.value != null }["MOOT_WAKE_NO_READ_ALERT_SECONDS"] == "3600"
    )
    error_message = "notify_agent and extra_env must reach both apps."
  }
}

run "private_database_own_network" {
  command = apply

  variables {
    container_apps_subnet_id     = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-moot/subnets/snet-apps"
    postgres_delegated_subnet_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-moot/subnets/snet-db"
    postgres_private_dns_zone_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-net/providers/Microsoft.Network/privateDnsZones/moot.private.postgres.database.azure.com"
    postgres_allowed_ip_ranges   = { home = { start_ip_address = "203.0.113.7", end_ip_address = "203.0.113.7" } }
  }

  assert {
    condition = (
      !azurerm_postgresql_flexible_server.this.public_network_access_enabled &&
      length(azurerm_postgresql_flexible_server_firewall_rule.azure_services) == 0 &&
      length(azurerm_postgresql_flexible_server_firewall_rule.extra) == 0 &&
      azurerm_container_app_environment.this.infrastructure_subnet_id == var.container_apps_subnet_id &&
      azurerm_postgresql_flexible_server.this.delegated_subnet_id == var.postgres_delegated_subnet_id &&
      azurerm_postgresql_flexible_server.this.private_dns_zone_id == var.postgres_private_dns_zone_id
    )
    error_message = "Private access must disable the public endpoint and firewall rules and use the given subnets."
  }

  assert {
    condition     = length(azurerm_virtual_network.this) == 0 && length(azurerm_private_dns_zone.postgres) == 0
    error_message = "With your own network, Terraform must not create one."
  }
}

run "public_database_opt_in" {
  command = apply

  variables {
    postgres_public_access        = true
    postgres_allow_azure_services = true
    postgres_allowed_ip_ranges    = { home = { start_ip_address = "203.0.113.7", end_ip_address = "203.0.113.7" } }
  }

  assert {
    condition = (
      azurerm_postgresql_flexible_server.this.public_network_access_enabled &&
      azurerm_postgresql_flexible_server.this.delegated_subnet_id == null &&
      length(azurerm_postgresql_flexible_server_firewall_rule.azure_services) == 1 &&
      length(azurerm_postgresql_flexible_server_firewall_rule.extra) == 1 &&
      length(azurerm_virtual_network.this) == 0 &&
      azurerm_container_app_environment.this.infrastructure_subnet_id == null &&
      !output.network.postgres_private
    )
    error_message = "Public access must be explicit, with the Azure services rule only when asked for."
  }
}

run "public_database_without_azure_services_warns" {
  command = plan

  variables {
    postgres_public_access = true
  }

  assert {
    condition     = length(azurerm_postgresql_flexible_server_firewall_rule.azure_services) == 0
    error_message = "The Azure services rule must stay off unless asked for."
  }

  expect_failures = [check.public_database_reachable]
}

# command = plan: on apply the provisioner would call the Azure CLI.
run "migrate_on_apply" {
  command = plan

  variables {
    migrate_on_apply = true
  }

  assert {
    condition     = length(terraform_data.migrate) == 1 && length(azurerm_container_app_job.migrate) == 1
    error_message = "migrate_on_apply = true must run the migration job during apply."
  }
}

run "migrate_on_apply_without_apps" {
  command = plan

  variables {
    migrate_on_apply = true
    deploy_apps      = false
  }

  assert {
    condition     = length(terraform_data.migrate) == 0
    error_message = "Without the apps there is no migration job to run."
  }
}

run "custom_vnet_address_space" {
  command = plan

  variables {
    vnet_address_space = "172.20.8.0/22"
  }

  assert {
    condition     = azurerm_subnet.apps[0].address_prefixes == tolist(["172.20.8.0/23"]) && azurerm_subnet.postgres[0].address_prefixes == tolist(["172.20.10.0/28"])
    error_message = "Subnets must be carved from vnet_address_space."
  }
}

run "custom_secrets_are_used" {
  command = apply

  variables {
    encryption_key = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
    admin_token    = "admin-token-supplied-by-the-operator-0001"
  }

  assert {
    condition = (
      azurerm_key_vault_secret.core["encryption-key"].value == var.encryption_key &&
      azurerm_key_vault_secret.core["admin-token"].value == var.admin_token
    )
    error_message = "Supplied secrets must be used instead of generated ones."
  }
}

run "rejects_bad_encryption_key" {
  command = plan

  variables {
    encryption_key = "not-base64-of-32-bytes"
  }

  expect_failures = [var.encryption_key]
}

run "rejects_partial_github_config" {
  command = plan

  variables {
    github_client_id = "Iv1.0123456789abcdef"
  }

  expect_failures = [var.github_client_id]
}

run "rejects_managed_rules_on_standard" {
  command = plan

  variables {
    front_door_enabled               = true
    front_door_origin_ipv4_cidrs     = ["147.243.0.0/16"]
    front_door_managed_rules_enabled = true
  }

  expect_failures = [var.front_door_managed_rules_enabled]
}

run "rejects_azure_services_rule_on_private_database" {
  command = plan

  variables {
    postgres_allow_azure_services = true
  }

  expect_failures = [var.postgres_allow_azure_services]
}

run "rejects_own_app_subnet_without_database_subnet" {
  command = plan

  variables {
    container_apps_subnet_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-moot/subnets/snet-apps"
  }

  expect_failures = [azurerm_container_app_environment.this]
}

run "rejects_small_vnet" {
  command = plan

  variables {
    vnet_address_space = "10.40.0.0/24"
  }

  expect_failures = [var.vnet_address_space]
}

run "rejects_front_door_without_origin_ranges" {
  command = plan

  variables {
    front_door_enabled = true
  }

  expect_failures = [var.front_door_enabled]
}

run "rejects_ipv6_origin_ranges" {
  command = plan

  variables {
    front_door_enabled           = true
    front_door_origin_ipv4_cidrs = ["2a01:111:2050::/44"]
  }

  expect_failures = [var.front_door_origin_ipv4_cidrs]
}

run "rejects_private_database_without_app_subnet" {
  command = plan

  variables {
    postgres_delegated_subnet_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-moot/subnets/snet-db"
    postgres_private_dns_zone_id = "/subscriptions/00000000-0000-0000-0000-000000000003/resourceGroups/rg-net/providers/Microsoft.Network/privateDnsZones/moot.private.postgres.database.azure.com"
  }

  expect_failures = [var.postgres_delegated_subnet_id]
}

run "rejects_colliding_wake_secret_names" {
  command = plan

  variables {
    wake_secrets = {
      MOOT_WAKE_SECRET_GROK = "a"
      GROK                  = "b"
    }
  }

  expect_failures = [var.wake_secrets]
}
