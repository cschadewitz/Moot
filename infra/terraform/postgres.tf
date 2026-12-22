###############################################################################
# Azure Database for PostgreSQL Flexible Server 16
###############################################################################

resource "azurerm_postgresql_flexible_server" "this" {
  name                = local.names.postgres
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  version             = "16"
  sku_name            = var.postgres_sku_name
  storage_mb          = var.postgres_storage_mb

  administrator_login    = local.postgres_admin_login
  administrator_password = random_password.postgres["admin"].result

  authentication {
    password_auth_enabled         = true
    active_directory_auth_enabled = false
  }

  backup_retention_days        = var.postgres_backup_retention_days
  geo_redundant_backup_enabled = false

  # Private access (default): VNet-injected into a delegated subnet, no public
  # endpoint (network.tf). Public access (postgres_public_access = true):
  # reachable only through the firewall rules below.
  public_network_access_enabled = !local.postgres_private
  delegated_subnet_id           = local.postgres_subnet_id
  private_dns_zone_id           = local.postgres_dns_zone_id

  tags = local.tags

  # The server resolves through the private DNS zone, so the zone must be
  # linked to the VNet first.
  depends_on = [azurerm_private_dns_zone_virtual_network_link.postgres]

  lifecycle {
    # Azure picks an availability zone when none is given and reports it back;
    # ignore it so later plans do not try to move the server.
    ignore_changes = [zone]
  }
}

resource "azurerm_postgresql_flexible_server_database" "moot" {
  name      = "moot"
  server_id = azurerm_postgresql_flexible_server.this.id
  charset   = "UTF8"
  collation = "en_US.utf8"
}

# TLS is required by default on Flexible Server; pin it so it cannot drift off.
resource "azurerm_postgresql_flexible_server_configuration" "require_secure_transport" {
  name      = "require_secure_transport"
  server_id = azurerm_postgresql_flexible_server.this.id
  value     = "on"
}

resource "azurerm_postgresql_flexible_server_configuration" "extensions" {
  count = length(var.postgres_extensions) > 0 ? 1 : 0

  name      = "azure.extensions"
  server_id = azurerm_postgresql_flexible_server.this.id
  value     = join(",", var.postgres_extensions)

  # Server parameter updates conflict when run in parallel.
  depends_on = [azurerm_postgresql_flexible_server_configuration.require_secure_transport]
}

# Public access only. 0.0.0.0-0.0.0.0 is Azure's special rule for "allow Azure
# services and resources": it admits every Azure tenant's outbound IPs, not just
# this deployment's. Off unless postgres_allow_azure_services is set; private
# access (the default) needs no firewall rules at all.
resource "azurerm_postgresql_flexible_server_firewall_rule" "azure_services" {
  count = !local.postgres_private && var.postgres_allow_azure_services ? 1 : 0

  name             = "AllowAllAzureServicesAndResourcesWithinAzureIps"
  server_id        = azurerm_postgresql_flexible_server.this.id
  start_ip_address = "0.0.0.0"
  end_ip_address   = "0.0.0.0"
}

resource "azurerm_postgresql_flexible_server_firewall_rule" "extra" {
  for_each = local.postgres_private ? {} : var.postgres_allowed_ip_ranges

  name             = each.key
  server_id        = azurerm_postgresql_flexible_server.this.id
  start_ip_address = each.value.start_ip_address
  end_ip_address   = each.value.end_ip_address
}
