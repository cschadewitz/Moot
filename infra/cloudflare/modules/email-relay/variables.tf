variable "account_id" {
  description = "Cloudflare account ID."
  type        = string
}

variable "zone_id" {
  description = "Zone that receives mail for address (Email Routing must be on, or set manage_zone)."
  type        = string
}

variable "script_name" {
  description = "Name of the email relay Worker."
  type        = string
  default     = "moot-email-relay"
}

variable "bundle_path" {
  description = "Path of apps/email-relay/dist/email-relay.js (built by `npm run build`)."
  type        = string
}

variable "compatibility_date" {
  description = "Workers compatibility date."
  type        = string
  default     = "2026-11-01"
}

variable "address" {
  description = "Address whose mail goes to the relay (the ingest source's moot_address), e.g. moot@example.com."
  type        = string
}

variable "ingest_url" {
  description = "Moot email ingest URL: https://<moot>/ingest/email/<ing_...>."
  type        = string

  validation {
    condition     = can(regex("^https://[^/?#]+/ingest/email/ing_[0-9A-HJKMNP-TV-Z]{26}$", var.ingest_url))
    error_message = "ingest_url must be https://<host>/ingest/email/ing_<ULID>."
  }
}

variable "ingest_secret" {
  description = "The ingest source's HMAC secret."
  type        = string
  sensitive   = true
}

variable "allowed_from" {
  description = "Optional From address the relay accepts; other senders are rejected before Moot is called."
  type        = string
  default     = null
}

variable "manage_zone" {
  description = "Turn Email Routing on for the zone. Destroying this turns Email Routing off for the whole zone, so leave false when it is already on."
  type        = bool
  default     = false
}

variable "observability_enabled" {
  description = "Turn on Workers Logs for the relay."
  type        = bool
  default     = true
}
