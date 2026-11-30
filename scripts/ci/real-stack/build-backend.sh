#!/usr/bin/env bash
# Run inside a networkless, capability-free container. The successful output
# is only the self-contained files copied by Backend's production runtime stage.
set -Eeuo pipefail

printf '%s  Dockerfile\n' '457c5b842bc5aa035e19cc3b5c5d7dc7556a630ff4d6c789d897e9b5da1d4f98' | sha256sum -c -
printf '%s\n' '#!/bin/sh' 'exec node /pnpm/bin/pnpm.cjs "$@"' > /tmp/pnpm
chmod 755 /tmp/pnpm
export PATH=/tmp:$PATH
export npm_config_offline=true npm_config_store_dir=/store
export DEVELOPMENT_CANDIDATE_BUILD= CI=true
# Prisma copies the query engine under the basename of the provided override.
# Keep the runtime's auto-detected Debian binary name in the generated client.
query_engine="$(mktemp -d)/libquery_engine-debian-openssl-3.0.x.so.node"
cp "$PRISMA_QUERY_ENGINE_LIBRARY" "$query_engine"
export PRISMA_QUERY_ENGINE_LIBRARY="$query_engine"
pnpm install --offline --frozen-lockfile

# Reuse the pinned production compile, closure and internal identity commands.
# Strip the buildkit store mount and execute only RUN bodies between install and
# the runtime stage. Isolation is established by the caller before this read.
recipe="$(mktemp -d)"
sed -n '/^RUN pnpm --filter @global\/db generate$/,/^FROM runtime-base AS runtime$/p' Dockerfile |
  awk -v recipe="$recipe" '/^RUN / {
         step++
         file=sprintf("%s/patrol-build-%02d.sh", recipe, step)
         sub(/^RUN (--mount=[^ ]+ )?/, "")
         print > file
         more=/\\$/
         next
       }
       more {
         sub(/pnpm config set store-dir \/pnpm\/store/, "true")
         print > file
         more=/\\$/
       }'
for step in "$recipe"/patrol-build-*.sh; do
  test -s "$step"
  number=${step##*-}
  number=${number%.sh}
  printf 'PATROL_BACKEND_BUILD_STEP %s\n' "$number"
  if bash -euo pipefail "$step"; then
    continue
  else
    code=$?
    printf 'PATROL_BACKEND_BUILD_EXIT %s\n' "$code"
    exit "$code"
  fi
done

mkdir -p /out/apps/{api,site-renderer} /out/packages/contracts
mv /tmp/api-runtime-deploy/node_modules /out/apps/api/
mv /tmp/renderer-runtime-deploy/node_modules /out/apps/site-renderer/
cp -a /tmp/site-renderer-runtime/. /out/apps/site-renderer/
cp -a packages/contracts/{package.json,dist} /out/packages/contracts/
cp -a apps/api/{package.json,dist} /out/apps/api/
cp package.json runtime-entrypoint.mjs /out/
cp scripts/verify-runtime-image.mjs /out/runtime-image-verifier.mjs
node /out/runtime-image-verifier.mjs /out
