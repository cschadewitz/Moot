provider "cloudflare" {
  # Null (the default) makes the provider read CLOUDFLARE_API_TOKEN from the environment, which keeps the
  # token out of tfvars files and state.
  api_token = var.cloudflare_api_token
}
