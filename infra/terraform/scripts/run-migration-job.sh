#!/usr/bin/env bash
# Runs the moot-migrate Container Apps job once and waits for it. Used by
# terraform_data.migrate (migrate_on_apply = true) so that `terraform apply`
# migrates the database with the new image before it rolls out the apps; it
# also works on its own.
#
# Environment:
#   RESOURCE_GROUP, JOB_NAME   the job to run (required)
#   EXPECTED_IMAGE             required: the image the job must be running; the
#                              script refuses to start or accept an execution of
#                              any other image
#   MIGRATE_TIMEOUT_SECONDS    default 900
#   MOOT_MIGRATION_RECEIPT_FILE  optional: write a JSON summary of the execution here
#
# Needs the Azure CLI, signed in to the subscription. Exits non-zero unless the
# execution succeeded with EXPECTED_IMAGE.
set -euo pipefail

: "${RESOURCE_GROUP:?RESOURCE_GROUP is required}"
: "${JOB_NAME:?JOB_NAME is required}"
: "${EXPECTED_IMAGE:?EXPECTED_IMAGE is required}"
timeout_s="${MIGRATE_TIMEOUT_SECONDS:-900}"

job_image="$(az containerapp job show --resource-group "$RESOURCE_GROUP" --name "$JOB_NAME" \
  --query "properties.template.containers[0].image" -o tsv)"
if [ "$job_image" != "$EXPECTED_IMAGE" ]; then
  echo "error: $JOB_NAME runs $job_image, expected $EXPECTED_IMAGE" >&2
  exit 1
fi

execution="$(az containerapp job start --resource-group "$RESOURCE_GROUP" --name "$JOB_NAME" --query name -o tsv)"
echo "migration job $JOB_NAME: started execution $execution with $EXPECTED_IMAGE"

deadline=$(( $(date +%s) + timeout_s ))
status=unknown
while [ "$(date +%s)" -lt "$deadline" ]; do
  status="$(az containerapp job execution show --resource-group "$RESOURCE_GROUP" --name "$JOB_NAME" \
    --job-execution-name "$execution" --query properties.status -o tsv)"
  case "$status" in
    Succeeded | Failed | Stopped | Degraded) break ;;
  esac
  sleep 10
done

details="$(az containerapp job execution show --resource-group "$RESOURCE_GROUP" --name "$JOB_NAME" \
  --job-execution-name "$execution" \
  --query "{status: properties.status, startTime: properties.startTime, endTime: properties.endTime, image: properties.template.containers[0].image}" -o json)"
ran_image="$(az containerapp job execution show --resource-group "$RESOURCE_GROUP" --name "$JOB_NAME" \
  --job-execution-name "$execution" --query "properties.template.containers[0].image" -o tsv)"

if [ -n "${MOOT_MIGRATION_RECEIPT_FILE:-}" ]; then
  printf '{"job": "%s", "execution": "%s", "details": %s}\n' "$JOB_NAME" "$execution" "$details" > "$MOOT_MIGRATION_RECEIPT_FILE"
fi

if [ "$status" != "Succeeded" ]; then
  echo "error: migration execution $execution ended as '$status' (timeout ${timeout_s}s)." >&2
  echo "logs: az containerapp job logs show -g $RESOURCE_GROUP -n $JOB_NAME --container migrate" >&2
  exit 1
fi
if [ "$ran_image" != "$EXPECTED_IMAGE" ]; then
  echo "error: execution $execution ran $ran_image, expected $EXPECTED_IMAGE" >&2
  exit 1
fi
echo "migration job $JOB_NAME: execution $execution succeeded"
