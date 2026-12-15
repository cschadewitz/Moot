# Remote state (recommended). State for this configuration holds every generated secret (encryption key, admin
# token, owner secret, session secret) and the database password, so keep it in a private, encrypted store and
# never commit it.
#
# Without a backend block Terraform keeps a local terraform.tfstate, which is fine for a first try. To keep state
# in Cloudflare R2 (S3-compatible), create a bucket and an R2 API token (Object Read & Write on that bucket), export
# its key pair as AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY, uncomment the block below and run
# `terraform init -migrate-state`.
#
# terraform {
#   backend "s3" {
#     bucket                      = "moot-tfstate"
#     key                         = "moot/cloudflare.tfstate"
#     region                      = "auto"
#     endpoints                   = { s3 = "https://<ACCOUNT_ID>.r2.cloudflarestorage.com" }
#     use_path_style              = true
#     skip_credentials_validation = true
#     skip_region_validation      = true
#     skip_requesting_account_id  = true
#     skip_metadata_api_check     = true
#     skip_s3_checksum            = true
#   }
# }
