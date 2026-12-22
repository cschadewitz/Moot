# Moot server image (contracts/config.md, "Process contract").
#
# One image for every role: MOOT_ROLE=api | dispatcher | all. It also carries the `moot` CLI.
# Build context is the repository root:
#
#   docker build -f deploy/docker/Dockerfile -t moot:local .
#
# Behind a TLS-intercepting proxy, give npm the proxy's CA as a build secret (never baked into a layer):
#
#   docker build -f deploy/docker/Dockerfile --secret id=npm_ca,src=/path/to/ca.pem -t moot:local .
#
# The ignore file next to this Dockerfile (Dockerfile.dockerignore) keeps node_modules, dist, .git,
# infra, docs and local env files out of the build context.

ARG NODE_IMAGE=node:22-alpine

# ---------------------------------------------------------------------------------------------
# build: install every dependency (dev included) and compile every workspace with `tsc -b`
# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=secret,id=npm_ca \
    set -eu; \
    if [ -s /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi; \
    if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
RUN npm run build
# Stage what the runtime needs: the root and workspace manifests, the lockfile (committed, or the one
# `npm install` just wrote, so production installs resolve the same versions), compiled output and
# SQL migrations. Sources, tests and dev tooling stay behind.
RUN set -eu; \
    mkdir -p /out; \
    cp package.json package-lock.json /out/; \
    for dir in packages/* apps/*; do \
      [ -f "$dir/package.json" ] || continue; \
      mkdir -p "/out/$dir"; \
      cp "$dir/package.json" "/out/$dir/"; \
      if [ -d "$dir/dist" ]; then cp -R "$dir/dist" "/out/$dir/"; fi; \
      if [ -d "$dir/migrations" ]; then cp -R "$dir/migrations" "/out/$dir/"; fi; \
    done; \
    find /out -name '*.tsbuildinfo' -delete; \
    test -f /out/apps/server/dist/main.js

# ---------------------------------------------------------------------------------------------
# deps: production dependencies only, with the workspace links (node_modules/@moot/* -> packages/*)
# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY --from=build /out/ ./
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=secret,id=npm_ca \
    set -eu; \
    if [ -s /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi; \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ---------------------------------------------------------------------------------------------
# runtime
# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app
# Files stay root-owned: the service user can read but not modify the application.
COPY --from=deps /app ./
# `moot` CLI on the PATH (packages/cli, bin dist/cli.js).
RUN printf '#!/bin/sh\nexec node /app/packages/cli/dist/cli.js "$@"\n' > /usr/local/bin/moot \
 && chmod 0755 /usr/local/bin/moot
# The source commit, reported at GET / and in the start-up log lines, so a deployment can check which build
# is serving. Declared late so that changing it does not invalidate the cached layers above.
ARG MOOT_COMMIT=""
ENV MOOT_BUILD_COMMIT=${MOOT_COMMIT}
# Non-root: the `node` user (uid 1000) that the base image provides.
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -q -T 4 -O /dev/null "http://127.0.0.1:${PORT:-8080}/healthz" || exit 1
CMD ["node", "apps/server/dist/main.js"]
