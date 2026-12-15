###############################################################################
# Optional email relay (off by default): Email Routing -> apps/email-relay -> /ingest/email/<id>
###############################################################################
#
# Two applies: first deploy Moot, create the email ingest source with the moot CLI (it prints the source id and
# secret once), then set email_relay_enabled and the email_* variables and apply again. See README.md.

module "email_relay" {
  source = "./modules/email-relay"
  count  = var.email_relay_enabled ? 1 : 0

  account_id         = var.cloudflare_account_id
  zone_id            = coalesce(var.email_zone_id, var.zone_id)
  script_name        = "${var.worker_name}-email-relay"
  bundle_path        = coalesce(var.email_relay_bundle_path, "${path.module}/../../apps/email-relay/dist/email-relay.js")
  compatibility_date = var.compatibility_date

  address       = var.email_relay_address
  ingest_url    = "${coalesce(var.moot_ingest_base_url, local.public_base_url)}/ingest/email/${var.email_ingest_source_id}"
  ingest_secret = var.email_ingest_secret
  allowed_from  = var.email_relay_allowed_from
  manage_zone   = var.email_routing_manage_zone

  observability_enabled = var.observability_enabled
}
