# Moot on Azure (alternative deployment)

Cloudflare with Supabase is Moot's rehearsed deployment ([setup guide](setup-guide.md)). This page covers the
alternative: the Node server on Azure Container Apps with Azure Database for PostgreSQL. **It has not been applied
to a live subscription yet.** Deploy to a non-production subscription first, and do not rely on it for production
before that has passed.

The first part is for a person. The second is a checkable procedure for a coding agent. Everything after the
deployment (bootstrap, connecting agents, operations) is the same as in the setup guide, from
[section 6](setup-guide.md#6-first-time-bootstrap) on. Two settings differ there: entries of the `wake_secrets`
Terraform variable are mapped into the dispatcher, and the server's secrets live in Key Vault.

## Deploy by hand

Terraform in [`infra/terraform`](../infra/terraform) creates everything: a resource group, a private
network, a Container Apps environment with two apps (`moot-api` with public HTTPS ingress,
`moot-dispatcher` with none) and a migration job (`moot-migrate`), PostgreSQL Flexible Server 16 with no
public endpoint, Key Vault for every secret, a container registry, one managed identity per workload (each
reads only its own secrets) and a Log Analytics workspace. Full reference:
[`infra/terraform/README.md`](../infra/terraform/README.md). It has not been applied to a live subscription
yet: deploy to a non-production subscription first.

**Prerequisites**

- An Azure subscription where you can create resources **and role assignments** (Owner, or Contributor
  plus User Access Administrator).
- Azure CLI 2.60 or later, Terraform 1.9 or later, Node 22 (for the `moot` CLI).
- If your account cannot register resource providers, ask an owner to run
  `az provider register --namespace Microsoft.App` once.

**Deploy.** The apps need the image, and the registry that holds the image is created by the same
Terraform, so the first deployment is two applies with an image build in between, then the migration
job:

```sh
az login
az account set --subscription "<subscription name or id>"
export ARM_SUBSCRIPTION_ID=$(az account show --query id -o tsv)

cd infra/terraform
cp terraform.tfvars.example terraform.tfvars     # edit: location, notify_agent, optional custom_domain
terraform init

terraform plan -var deploy_apps=false -out=infra.tfplan   # 1. everything except the apps (review it)
terraform apply infra.tfplan                               #    10-15 minutes
cd ../..
eval "$(terraform -chdir=infra/terraform output -raw acr_build_command)"   # 2. az acr build of the image
cd infra/terraform
terraform plan -out=apps.tfplan && terraform apply apps.tfplan            # 3. moot-migrate, moot-api, moot-dispatcher
eval "$(terraform output -raw migrate_command)"            # 4. roles + migrations (README: wait for it)

curl -fsS "$(terraform output -raw public_base_url)/readyz"     # {"ok":true}
terraform output -raw mcp_url                                   # what you give the agents
```

The apps report ready once the migration job has finished (the README has a small `migrate` shell
function that starts the job and waits for it). Keep the Terraform state private: it contains every
generated secret (the README shows how to move it to a storage account).

**Admin token and owner password.** Terraform generates both and stores them in Key Vault:

```sh
export MOOT_URL=$(terraform output -raw public_base_url)
export MOOT_ADMIN_TOKEN=$(eval "$(terraform output -raw admin_token_command)")
eval "$(terraform output -raw owner_secret_command)"     # prints the owner password for the OAuth authorize page
```

**Custom domain.** Pick the final hostname early: changing it changes the OAuth issuer, and ChatGPT and
Claude connectors must then reconnect. Without Front Door, deploy once, create a `CNAME` to the app's
default hostname and the `asuid` `TXT` record, set `custom_domain`, apply, then run
`eval "$(terraform output -raw custom_domain_bind_command)"` to bind the free managed certificate. With
Front Door (`front_door_enabled = true`), create the `CNAME` and `_dnsauth` `TXT` records from
`terraform output custom_domain_dns_records`. Front Door also needs `front_door_origin_ipv4_cidrs` (the
`AzureFrontDoor.Backend` ranges): `moot-api` then accepts connections only from Front Door and only
requests carrying your profile's `X-Azure-FDID` header, and only then reads the client IP from the second
entry from the right of `X-Forwarded-For` (`MOOT_PROXY_HOPS=2`). Terraform sets all of this.

**Cost.** List prices in `eastus2`: PostgreSQL B1ms about 16 USD a month, the two small Container Apps
about 10 to 35, the registry about 5, logs 1 to 5, Key Vault under 1: **about 35 to 60 USD a month**.
Front Door Standard adds about 35 (Premium with managed WAF rules about 330).

**Updates.** Build with a new tag and apply it:

```sh
TAG=$(git rev-parse --short HEAD)
az acr build --registry "$(terraform -chdir=infra/terraform output -raw acr_name)" \
  --image "moot:$TAG" --build-arg MOOT_COMMIT="$(git rev-parse HEAD)" --file deploy/docker/Dockerfile .
terraform -chdir=infra/terraform apply -var image_tag="$TAG"
eval "$(terraform -chdir=infra/terraform output -raw migrate_command)"   # then wait for it
```

To have `terraform apply` run the migration itself, before the apps roll out, and stop if it fails, set
`migrate_on_apply = true` (needs the Azure CLI where Terraform runs; see the Terraform README). `GET /` on
the api reports the commit it was built from.

**Backups.** On Azure, PostgreSQL keeps 7 days of automatic backups (`postgres_backup_retention_days`),
restorable to a point in time from the portal or `az postgres flexible-server restore`. Secret
rotation is described in [`infra/terraform/README.md`](../infra/terraform/README.md#rotating-secrets).

**Logs.** `az containerapp logs show --name moot-api --resource-group rg-moot --follow`.

## Procedure for a coding agent

Read [`agent-install.md`](agent-install.md) first: its conventions, inputs, general preflight checks and security
rules apply here too. This procedure replaces its procedures B and C; continue with its
[section 7](agent-install.md#7-bootstrap-with-a-seed-file) afterwards. Also get from the human: the subscription
name or id, the region (default `eastus2`), the name prefix (default `moot`), an optional custom domain and who
controls its DNS. They run `az login` in their own shell.

Preflight:

```sh
az version --query '"azure-cli"' -o tsv
# expect: 2.60.0 or later
terraform version | head -n 1
# expect: Terraform v1.9.0 or later
az account show --query '{name:name, id:id}' -o json
# expect: the subscription the human named. An error asking to run "az login": STOP, ask the human to run it.
```

Reference: [`infra/terraform/README.md`](../infra/terraform/README.md).

**Z0. Approval gate. STOP** and ask the human to approve, quoting: target Azure, the subscription and
region, the resources (Container Apps `moot-api` and `moot-dispatcher`, the `moot-migrate` job, a private
VNet, PostgreSQL Flexible Server B1ms without a public endpoint, Key Vault, container registry, three
managed identities, Log Analytics), that this Terraform has not yet been applied to a live subscription
(recommend a non-production subscription first), and the cost of about 35 to 60 USD a month with the
defaults (Front Door adds about 35). Continue only after a clear yes.

**Z1. Configure.**

```sh
export ARM_SUBSCRIPTION_ID=$(az account show --query id -o tsv)
test -e infra/terraform/terraform.tfvars || cp infra/terraform/terraform.tfvars.example infra/terraform/terraform.tfvars
```

Edit `infra/terraform/terraform.tfvars`: `location`, `name_prefix`, `notify_agent` (the alert recipient
from section 2 of `agent-install.md`), and `custom_domain` only if the human gave one. Put no secrets in this file; Terraform
generates them. `terraform.tfvars` is git-ignored; check with `git check-ignore infra/terraform/terraform.tfvars`
(expect the path printed).

```sh
terraform -chdir=infra/terraform init -input=false
# expect: "Terraform has been successfully initialized!"
terraform -chdir=infra/terraform validate
# expect: "Success! The configuration is valid."
```

Terraform state holds every generated secret. If the human wants remote state, follow "Remote state" in
the Terraform README before the first apply.

**Z2. Phase 1: everything except the apps (10 to 15 minutes).**

```sh
terraform -chdir=infra/terraform plan -input=false -var deploy_apps=false -out=phase1.tfplan
terraform -chdir=infra/terraform apply -input=false phase1.tfplan
# expect: "Apply complete! Resources: N added, 0 changed, 0 destroyed."
```

**Z3. Build and push the image** (ACR Tasks, from the repository root):

```sh
eval "$(terraform -chdir=infra/terraform output -raw acr_build_command)"
# expect: the build log ends with "Run ID: ... was successful after ..."
```

**Z4. Phase 2: the apps and the migration job, then run the job.**

```sh
terraform -chdir=infra/terraform plan -input=false -out=phase2.tfplan
terraform -chdir=infra/terraform apply -input=false phase2.tfplan
# expect: "Apply complete!"
rm -f infra/terraform/phase1.tfplan infra/terraform/phase2.tfplan

RG=$(terraform -chdir=infra/terraform output -raw resource_group_name)
JOB=$(terraform -chdir=infra/terraform output -raw migrate_job_name)
EXEC=$(az containerapp job start -g "$RG" -n "$JOB" --query name -o tsv)
for i in $(seq 1 60); do
  STATUS=$(az containerapp job execution show -g "$RG" -n "$JOB" --job-execution-name "$EXEC" --query properties.status -o tsv)
  case "$STATUS" in Succeeded|Failed|Stopped|Degraded) break ;; esac; sleep 10
done; echo "$STATUS"
# expect: Succeeded. If not: az containerapp job logs show -g "$RG" -n "$JOB" --container migrate
```

The job creates the database roles and applies the migrations; the apps report ready only after it has
succeeded. It is idempotent: run it again after every update that changes the image. If the operator set
`migrate_on_apply = true`, the apply runs the job itself before the apps (and fails if the job fails), so
skip the job commands above.

Idempotency: `terraform apply` can be re-run at any time; with nothing to do it reports
`No changes.` Re-running Z3 pushes the same tag again, which does not roll out a new revision (use a new
`image_tag` for updates, see the Terraform README).

**Z5. Verify the service.** The apps pick up the migrated schema within a few seconds of the job; allow up
to 5 minutes.

```sh
MOOT_URL=$(terraform -chdir=infra/terraform output -raw public_base_url)
for i in $(seq 1 30); do curl -fsS "$MOOT_URL/readyz" && break; sleep 10; done; echo
# expect: {"ok":true}
curl -sS "$MOOT_URL/"
# expect: {"name":"moot","version":"0.1.0","mcp":"<MOOT_URL>/mcp"}
```

**Z6. Custom domain (only if given).** Follow "Custom domain" in the Terraform README. The DNS records
are the human's: print `terraform -chdir=infra/terraform output custom_domain_dns_records`, **STOP** until
the human confirms the records exist, then continue as the README says. Pick the final domain before
connecting ChatGPT or Claude (section 8 of `agent-install.md`): a later change makes their OAuth connections fail.

**Z7. Working environment.** The admin token stays in Key Vault; `env.sh` fetches it each time without
printing it.

```sh
mkdir -p "$HOME/.moot-install" && chmod 700 "$HOME/.moot-install"
cat > "$HOME/.moot-install/env.sh" <<EOF
export MOOT_REPO='$(pwd)'
export MOOT_URL='$(terraform -chdir=infra/terraform output -raw public_base_url)'
export MOOT_TARGET='azure'
EOF
cat >> "$HOME/.moot-install/env.sh" <<'EOF'
export MOOT_ADMIN_TOKEN="$(eval "$(terraform -chdir="$MOOT_REPO/infra/terraform" output -raw admin_token_command)")"
moot() { node "$MOOT_REPO/packages/cli/dist/cli.js" "$@"; }
jcheck() { node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")); const ok=!!Function("r","a","return ("+process.argv[1]+");")(r,process.argv.slice(2)); console.log(ok?"PASS":"FAIL"); process.exit(ok?0:1)' "$@"; }
EOF
. "$HOME/.moot-install/env.sh" && moot admin agents list --json | jcheck 'r.agents.some(x => x.id === "moot")'
# expect: PASS
```

The owner password for the OAuth authorize page is for the human only. Tell them to run this in their own
terminal when they connect ChatGPT (section 8 of `agent-install.md`); do not run it yourself:
`eval "$(terraform -chdir=infra/terraform output -raw owner_secret_command)"`.

### Failure modes

| Where | Symptom | Cause | Recovery |
|---|---|---|---|
| Z2 | `403 ... ForbiddenByRbac` writing secrets | Role assignment not propagated yet | Wait 60 s, re-run the same apply |
| Z2 | `MissingSubscriptionRegistration` for `Microsoft.App` | Provider not registered and no rights to register | **STOP**: the human or a subscription owner runs `az provider register --namespace Microsoft.App` |
| Z3 | ACR Tasks unavailable | Subscription restriction | Build with Docker: "If ACR Tasks are not available" in the Terraform README |
| Z4 | Revision fails with image pull error | Image not pushed | Run Z3, then Z4 again |
| Z4 / Z5 | Key Vault reference error, or `readyz` 503 for minutes | Identity role still propagating; migration job not run or failed | Wait, re-run Z4 (including the job); `az containerapp job logs show -n moot-migrate -g <resource group> --container migrate` and `az containerapp logs show -n moot-api -g <resource group> --type console` |
