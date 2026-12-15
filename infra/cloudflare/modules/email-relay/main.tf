# Email Routing -> this Email Worker -> Moot /ingest/email/<id> (json_hmac). Works in front of the Cloudflare or
# the Azure deployment: only ingest_url differs.

resource "cloudflare_email_routing_settings" "this" {
  count   = var.manage_zone ? 1 : 0
  zone_id = var.zone_id
}

resource "cloudflare_workers_script" "relay" {
  account_id  = var.account_id
  script_name = var.script_name

  content_file   = var.bundle_path
  content_sha256 = filesha256(var.bundle_path)
  main_module    = "email-relay.js"

  compatibility_date = var.compatibility_date

  bindings = concat(
    [
      { type = "plain_text", name = "MOOT_INGEST_URL", text = var.ingest_url },
      { type = "secret_text", name = "MOOT_INGEST_SECRET", text = var.ingest_secret },
    ],
    var.allowed_from == null ? [] : [{ type = "plain_text", name = "MOOT_ALLOWED_FROM", text = var.allowed_from }],
  )

  observability = {
    enabled = var.observability_enabled
    logs = {
      enabled         = var.observability_enabled
      invocation_logs = true
    }
  }

  lifecycle {
    precondition {
      condition     = fileexists(var.bundle_path)
      error_message = "Email relay bundle not found at ${var.bundle_path}. Run `npm ci && npm run build` at the repository root first."
    }
  }
}

resource "cloudflare_email_routing_rule" "relay" {
  zone_id  = var.zone_id
  name     = "Moot email relay (${var.address})"
  enabled  = true
  priority = 10

  matchers = [{
    type  = "literal"
    field = "to"
    value = var.address
  }]

  actions = [{
    type  = "worker"
    value = [cloudflare_workers_script.relay.script_name]
  }]

  depends_on = [cloudflare_email_routing_settings.this]
}
