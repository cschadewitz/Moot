# Offline tests: `terraform test` runs these against a mocked cloudflare provider (no credentials, nothing
# is created). The random provider and terraform_data are real.
#
# The Hyperdrive config is never updated in place (see main.tf), so a change to any of its settings must
# replace it, in both input forms, and unchanged settings must leave it alone. The mocked provider gives
# each created config a new ID, so a changed `hyperdrive_id` output means the config was replaced.

mock_provider "cloudflare" {}

variables {
  cloudflare_account_id = "00000000000000000000000000000001"
  worker_bundle_path    = "tests/fixtures/worker.js"
  public_base_url       = "https://moot.example.com"
}

run "url_form" {
  variables {
    database_url = "postgres://moot_runtime:first-password@db.example.com:5432/postgres"
  }
}

run "url_form_unchanged" {
  variables {
    database_url = "postgres://moot_runtime:first-password@db.example.com:5432/postgres"
  }

  assert {
    condition     = output.hyperdrive_id == run.url_form.hyperdrive_id
    error_message = "Identical settings must not replace the Hyperdrive config."
  }
}

run "same_origin_as_separate_settings" {
  variables {
    database_host     = "db.example.com"
    database_port     = 5432
    database_name     = "postgres"
    database_user     = "moot_runtime"
    database_password = "first-password"
  }

  assert {
    condition     = output.hyperdrive_id == run.url_form.hyperdrive_id
    error_message = "The same origin given as separate settings must not replace the Hyperdrive config."
  }
}

run "separate_settings_host_changed" {
  variables {
    database_host     = "db2.example.com"
    database_port     = 5432
    database_name     = "postgres"
    database_user     = "moot_runtime"
    database_password = "first-password"
  }

  assert {
    condition     = output.hyperdrive_id != run.same_origin_as_separate_settings.hyperdrive_id
    error_message = "A new database_host must replace the Hyperdrive config."
  }
}

run "separate_settings_user_changed" {
  variables {
    database_host     = "db2.example.com"
    database_port     = 5432
    database_name     = "postgres"
    database_user     = "moot_runtime2"
    database_password = "first-password"
  }

  assert {
    condition     = output.hyperdrive_id != run.separate_settings_host_changed.hyperdrive_id
    error_message = "A new database_user must replace the Hyperdrive config."
  }
}

run "separate_settings_password_changed" {
  variables {
    database_host     = "db2.example.com"
    database_port     = 5432
    database_name     = "postgres"
    database_user     = "moot_runtime2"
    database_password = "second-password"
  }

  assert {
    condition     = output.hyperdrive_id != run.separate_settings_user_changed.hyperdrive_id
    error_message = "A new database_password must replace the Hyperdrive config."
  }
}

run "separate_settings_unchanged" {
  variables {
    database_host     = "db2.example.com"
    database_port     = 5432
    database_name     = "postgres"
    database_user     = "moot_runtime2"
    database_password = "second-password"
  }

  assert {
    condition     = output.hyperdrive_id == run.separate_settings_password_changed.hyperdrive_id
    error_message = "Identical separate settings must not replace the Hyperdrive config."
  }
}

run "url_form_password_changed" {
  variables {
    database_url = "postgres://moot_runtime2:third-password@db2.example.com:5432/postgres"
  }

  assert {
    condition     = output.hyperdrive_id != run.separate_settings_unchanged.hyperdrive_id
    error_message = "A new password in database_url must replace the Hyperdrive config."
  }
}

run "connection_limit_changed" {
  variables {
    database_url                       = "postgres://moot_runtime2:third-password@db2.example.com:5432/postgres"
    hyperdrive_origin_connection_limit = 10
  }

  assert {
    condition     = output.hyperdrive_id != run.url_form_password_changed.hyperdrive_id
    error_message = "A new connection limit must replace the Hyperdrive config."
  }
}
