###############################################################################
# Optional Azure Front Door (Standard or Premium) with a WAF policy.
# Off by default (front_door_enabled = false).
#
# Origin lock-down: moot-api keeps its *.azurecontainerapps.io endpoint, but its
# ingress then allows only front_door_origin_ipv4_cidrs (the AzureFrontDoor.Backend
# ranges, shared by every Front Door customer), and the app itself answers 403
# to any request without this profile's X-Azure-FDID header (MOOT_FRONT_DOOR_ID,
# container_apps.tf). Only with both in place does moot-api trust Front Door's
# X-Forwarded-For entry (MOOT_PROXY_HOPS=2).
###############################################################################

locals {
  fd_count               = var.front_door_enabled ? 1 : 0
  fd_custom_domain_count = var.front_door_enabled && var.custom_domain != null ? 1 : 0
}

resource "azurerm_cdn_frontdoor_profile" "this" {
  count = local.fd_count

  name                     = local.names.front_door
  resource_group_name      = azurerm_resource_group.this.name
  sku_name                 = var.front_door_sku_name
  response_timeout_seconds = 60 # long polls last up to 20 s
  tags                     = local.tags
}

resource "azurerm_cdn_frontdoor_endpoint" "this" {
  count = local.fd_count

  name                     = "${local.prefix}-${local.suffix}"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.this[0].id
  tags                     = local.tags
}

resource "azurerm_cdn_frontdoor_origin_group" "api" {
  count = local.fd_count

  name                     = "moot-api"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.this[0].id
  session_affinity_enabled = false

  # One origin, so no health probe (Front Door recommends none for a single
  # origin; probes from every edge would also keep the api busy).
  load_balancing {}
}

resource "azurerm_cdn_frontdoor_origin" "api" {
  count = local.fd_count

  name                          = "moot-api"
  cdn_frontdoor_origin_group_id = azurerm_cdn_frontdoor_origin_group.api[0].id
  enabled                       = true

  host_name                      = local.api_default_fqdn
  origin_host_header             = local.api_default_fqdn # Container Apps routes by Host
  http_port                      = 80
  https_port                     = 443
  certificate_name_check_enabled = true
  priority                       = 1
  weight                         = 1000
}

resource "azurerm_cdn_frontdoor_custom_domain" "this" {
  count = local.fd_custom_domain_count

  name                     = replace(var.custom_domain, ".", "-")
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.this[0].id
  host_name                = var.custom_domain

  tls {
    certificate_type = "ManagedCertificate"
    minimum_version  = "TLS12"
  }
}

resource "azurerm_cdn_frontdoor_route" "api" {
  count = local.fd_count

  name                          = "moot-api"
  cdn_frontdoor_endpoint_id     = azurerm_cdn_frontdoor_endpoint.this[0].id
  cdn_frontdoor_origin_group_id = azurerm_cdn_frontdoor_origin_group.api[0].id
  cdn_frontdoor_origin_ids      = [azurerm_cdn_frontdoor_origin.api[0].id]

  patterns_to_match      = ["/*"]
  supported_protocols    = ["Http", "Https"]
  https_redirect_enabled = true
  forwarding_protocol    = "HttpsOnly"
  link_to_default_domain = true

  cdn_frontdoor_custom_domain_ids = azurerm_cdn_frontdoor_custom_domain.this[*].id

  # No cache block: caching stays off (every response is per-caller).
}

resource "azurerm_cdn_frontdoor_custom_domain_association" "this" {
  count = local.fd_custom_domain_count

  cdn_frontdoor_custom_domain_id = azurerm_cdn_frontdoor_custom_domain.this[0].id
  cdn_frontdoor_route_ids        = [azurerm_cdn_frontdoor_route.api[0].id]
}

resource "azurerm_cdn_frontdoor_firewall_policy" "this" {
  count = local.fd_count

  name                = local.names.waf_policy
  resource_group_name = azurerm_resource_group.this.name
  sku_name            = var.front_door_sku_name
  enabled             = true
  mode                = var.front_door_waf_mode
  tags                = local.tags

  # Per client IP flood guard. Moot also limits posts per agent and failed
  # auth per IP in the app; this stops floods before they reach it.
  custom_rule {
    name                           = "RateLimitPerIp"
    enabled                        = true
    priority                       = 100
    type                           = "RateLimitRule"
    action                         = "Block"
    rate_limit_duration_in_minutes = 1
    rate_limit_threshold           = var.front_door_rate_limit_per_minute

    match_condition {
      match_variable = "RequestUri"
      operator       = "Contains"
      match_values   = ["/"] # every request
    }
  }

  dynamic "managed_rule" {
    for_each = var.front_door_managed_rules_enabled ? [1] : []
    content {
      type    = "Microsoft_DefaultRuleSet"
      version = "2.1"
      action  = "Block"
    }
  }
}

resource "azurerm_cdn_frontdoor_security_policy" "this" {
  count = local.fd_count

  name                     = "waf"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.this[0].id

  security_policies {
    firewall {
      cdn_frontdoor_firewall_policy_id = azurerm_cdn_frontdoor_firewall_policy.this[0].id

      association {
        patterns_to_match = ["/*"]

        domain {
          cdn_frontdoor_domain_id = azurerm_cdn_frontdoor_endpoint.this[0].id
        }

        dynamic "domain" {
          for_each = azurerm_cdn_frontdoor_custom_domain.this[*].id
          content {
            cdn_frontdoor_domain_id = domain.value
          }
        }
      }
    }
  }
}
