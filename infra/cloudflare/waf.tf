###############################################################################
# Optional zone rate limiting for the custom domain (off by default)
###############################################################################
#
# Moot already limits posts per agent and blocks an IP after repeated auth failures. This rule adds an edge
# limit per client IP on the API paths of custom_domain. Claude and ChatGPT reach Moot from shared provider
# egress ranges (many users, few addresses), so list those ranges in rate_limit_exempt_cidrs: the rule must
# never block Anthropic's or OpenAI's published egress IPs.

locals {
  rate_limit_paths = "(http.request.uri.path eq \"/mcp\" or starts_with(http.request.uri.path, \"/v1/\") or starts_with(http.request.uri.path, \"/oauth/\") or http.request.uri.path eq \"/admin\" or starts_with(http.request.uri.path, \"/admin/\"))"
  rate_limit_expression = join(" and ", compact([
    var.custom_domain == null || !var.rate_limit_match_host ? "" : "http.host eq \"${var.custom_domain}\"",
    local.rate_limit_paths,
    length(var.rate_limit_exempt_cidrs) == 0 ? "" : "not ip.src in {${join(" ", var.rate_limit_exempt_cidrs)}}",
  ]))
}

resource "cloudflare_ruleset" "rate_limit" {
  count = var.rate_limit_enabled ? 1 : 0

  zone_id     = var.zone_id
  name        = "${var.worker_name} rate limits"
  description = "Per-IP rate limit for Moot's /mcp, /v1, /oauth and /admin endpoints"
  kind        = "zone"
  phase       = "http_ratelimit"

  rules = [{
    ref         = "${replace(var.worker_name, "-", "_")}_api_rate_limit"
    description = "Moot: per-IP limit on /mcp, /v1, /oauth and /admin (provider egress ranges exempt)"
    expression  = local.rate_limit_expression
    action      = "block"
    enabled     = true
    ratelimit = {
      characteristics     = ["cf.colo.id", "ip.src"]
      period              = var.rate_limit_period_seconds
      requests_per_period = var.rate_limit_requests_per_period
      mitigation_timeout  = var.rate_limit_mitigation_timeout_seconds
    }
  }]
}
