###############################################################################
# Private networking (default): a VNet with one subnet for the Container Apps
# environment and one delegated to PostgreSQL, plus the private DNS zone the
# server resolves through. The database then has no public endpoint.
#
# Bring your own network instead with container_apps_subnet_id,
# postgres_delegated_subnet_id and postgres_private_dns_zone_id, or opt into a
# public database with postgres_public_access = true.
###############################################################################

locals {
  postgres_private = !var.postgres_public_access
  managed_network  = local.postgres_private && var.postgres_delegated_subnet_id == null

  vnet_prefix_length = tonumber(split("/", var.vnet_address_space)[1])

  container_apps_subnet_id = local.managed_network ? azurerm_subnet.apps[0].id : var.container_apps_subnet_id
  postgres_subnet_id       = !local.postgres_private ? null : local.managed_network ? azurerm_subnet.postgres[0].id : var.postgres_delegated_subnet_id
  postgres_dns_zone_id     = !local.postgres_private ? null : local.managed_network ? azurerm_private_dns_zone.postgres[0].id : var.postgres_private_dns_zone_id
}

resource "azurerm_virtual_network" "this" {
  count = local.managed_network ? 1 : 0

  name                = local.names.vnet
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  address_space       = [var.vnet_address_space]
  tags                = local.tags
}

# The environment is Consumption-only: its subnet must be /23 or larger, empty
# and not delegated. First /23 of the address space.
resource "azurerm_subnet" "apps" {
  count = local.managed_network ? 1 : 0

  name                 = "snet-apps"
  resource_group_name  = azurerm_resource_group.this.name
  virtual_network_name = azurerm_virtual_network.this[0].name
  address_prefixes     = [cidrsubnet(var.vnet_address_space, 23 - local.vnet_prefix_length, 0)]
}

# PostgreSQL needs a subnet of its own (/28 or larger) delegated to it. The /28
# right after the apps subnet.
resource "azurerm_subnet" "postgres" {
  count = local.managed_network ? 1 : 0

  name                 = "snet-postgres"
  resource_group_name  = azurerm_resource_group.this.name
  virtual_network_name = azurerm_virtual_network.this[0].name
  address_prefixes     = [cidrsubnet(var.vnet_address_space, 28 - local.vnet_prefix_length, 32)]

  delegation {
    name = "postgres"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

# Zone names created through the API must end in .postgres.database.azure.com.
resource "azurerm_private_dns_zone" "postgres" {
  count = local.managed_network ? 1 : 0

  name                = "${local.names.postgres}.private.postgres.database.azure.com"
  resource_group_name = azurerm_resource_group.this.name
  tags                = local.tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "postgres" {
  count = local.managed_network ? 1 : 0

  name                  = local.names.vnet
  resource_group_name   = azurerm_resource_group.this.name
  private_dns_zone_name = azurerm_private_dns_zone.postgres[0].name
  virtual_network_id    = azurerm_virtual_network.this[0].id
  registration_enabled  = false
  tags                  = local.tags
}

# A public database the apps cannot reach is almost certainly a mistake: without
# VNet integration, Container Apps have no fixed outbound IPs to allow.
check "public_database_reachable" {
  assert {
    condition     = local.postgres_private || var.postgres_allow_azure_services || var.container_apps_subnet_id != null
    error_message = "postgres_public_access is on but postgres_allow_azure_services is off and the apps have no VNet: the apps will not be able to reach the database unless you add their outbound IPs yourself."
  }
}
