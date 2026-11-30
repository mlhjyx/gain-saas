# shellcheck shell=bash
# Sourced by the trusted launcher on the hosted runner.
registry=ghcr.io/mlhjyx/global-backend
engine_base="$project-engine-base:fixture"
engine_local="$project-engine:fixture"

engine_image_receipt() {
  local source=$1 kind=$2 digest=$3
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]]
  [[ $(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$engine_image") == "$ENGINE_SHA" ]]
  jq -n --arg revision "$ENGINE_SHA" --arg digest "$digest" --arg source "$source" --arg kind "$kind" \
    '{revision:$revision,digest:$digest,source:$source,digestKind:$kind}' > "$evidence/engine-image.json"
  record image-revision verified
}

resolve_engine_digest() {
  # Only a verified registry MANIFEST_UNKNOWN selects the build path. Network,
  # auth and corrupt-manifest failures stay visible as preparation failures.
  local token status digest header
  token=$(curl -fsS --retry 2 --max-time 15 \
    'https://ghcr.io/token?service=ghcr.io&scope=repository:mlhjyx/global-backend:pull' | jq -er '.token')
  status=$(curl -sS --retry 2 --max-time 20 --config - -D "$state/manifest.headers" \
    -o "$state/manifest.json" -w '%{http_code}' "https://ghcr.io/v2/mlhjyx/global-backend/manifests/$ENGINE_SHA" <<CURL
header = "Authorization: Bearer $token"
header = "Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json"
CURL
)
  case "$status" in
    200)
      digest="sha256:$(sha256sum "$state/manifest.json" | cut -d' ' -f1)"
      header=$(awk 'tolower($1)=="docker-content-digest:" {gsub(/\r/,"",$2); print $2}' "$state/manifest.headers" | tail -n1)
      [[ $digest == "$header" ]]
      printf '%s\n' "$digest"
      ;;
    404)
      jq -e '.errors | any(.code == "MANIFEST_UNKNOWN")' "$state/manifest.json" >/dev/null
      record backend-exact-tag manifest_unknown >&2
      ;;
    *) return 1 ;;
  esac
}

prepare_engine() {
  if [[ -n ${ENGINE_DIGEST:-} ]]; then
    engine_image="$registry@$ENGINE_DIGEST"
    if [[ $scenario == digest ]]; then engine_image="$registry@sha256:$(printf '%064d' 0)"; fi
    pull_image "$engine_image"
    docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$engine_image" |
      grep -Fx "$engine_image" >/dev/null
    engine_image_receipt published registry_manifest "$ENGINE_DIGEST"
    return
  fi

  # Registry access only for fixed tools and the isolated, lock-only prefetch.
  mkdir "$state"/{engine-fetch,engine-pnpm,engine-store,engine-cache}
  curl -fsSL --retry 2 --max-time 60 https://registry.npmjs.org/pnpm/-/pnpm-9.15.9.tgz -o "$state/engine-pnpm.tgz"
  local integrity
  integrity=$(openssl dgst -sha512 -binary "$state/engine-pnpm.tgz" | openssl base64 -A)
  [[ $integrity == 'aARhQYk8ZvrQHAeSMRKOmvuJ74fiaR1p5NQO7iKJiClf1GghgbrlW1hBjDolO95lpQXsfF+UA+zlzDzTfc8lMQ==' ]]
  tar -xzf "$state/engine-pnpm.tgz" -C "$state/engine-pnpm" --strip-components=1
  run_container engine-lock --network none --cap-drop ALL -u "$(id -u):$(id -g)" \
    -v "$engine:/source:ro" "$node_image" bash -euc '
      [[ $(node -p "require(\"/source/package.json\").packageManager") == pnpm@9.15.9 ]]
      if grep -Eq "tarball:|repo:|git\+|patchedDependencies:" /source/pnpm-lock.yaml; then exit 1; fi
      cat /source/pnpm-lock.yaml
    ' > "$state/engine-fetch/pnpm-lock.yaml"
  run_container engine-prefetch --cap-drop ALL -u "$(id -u):$(id -g)" -e HOME=/tmp -w /fetch \
    -v "$state/engine-pnpm:/pnpm:ro" -v "$state/engine-fetch:/fetch" -v "$state/engine-store:/store" \
    "$node_image" node /pnpm/bin/pnpm.cjs fetch --ignore-scripts --store-dir /store \
    --registry=https://registry.npmjs.org/ > "$state/engine-prefetch.log" 2>&1
  run_container engine-metadata --cap-drop ALL -u "$(id -u):$(id -g)" \
    -v "$state/engine-fetch:/fetch:ro" -v "$state/engine-cache:/cache" \
    -v "$here/backend-registry-cache.mjs:/registry-cache.mjs:ro" "$node_image" \
    node /registry-cache.mjs /fetch/pnpm-lock.yaml /cache > "$state/engine-metadata.log" 2>&1
  record backend-dependencies fetched
  docker build --label "$label" -f "$here/images/backend-base.Dockerfile" \
    -t "$engine_base" "$state/empty" > "$state/engine-base.log" 2>&1
}

build_engine() {
  [[ ! -s "$evidence/engine-image.json" ]] || return 0
  local built_at
  built_at=$(date -u +'%Y-%m-%dT%H:%M:%S.000Z')
  mkdir "$state/engine-runtime"
  run_container engine-build --network none --cap-drop ALL -u "$(id -u):$(id -g)" -e HOME=/tmp \
    -w /workspace -e XDG_CACHE_HOME=/cache -e BUILD_SHA="$ENGINE_SHA" -e BUILT_AT="$built_at" -e PRISMA_GENERATE_SKIP_AUTOINSTALL=1 \
    -v "$engine:/workspace" -v "$state/engine-runtime:/out" -v "$here:/harness:ro" \
    -v "$state/engine-pnpm:/pnpm:ro" -v "$state/engine-store:/store" -v "$state/engine-cache:/cache:ro" \
    -v "$state/prisma:/prisma:ro" "${prisma_env[@]}" "$engine_base" bash /harness/build-backend.sh \
    > "$state/engine-build.log" 2>&1
  record backend-build offline_compilation_verified
  record backend-image-assembly begin
  docker build --pull=false --network none --label "$label" --build-arg "RUNTIME_BASE=$engine_base" \
    --build-arg "BUILD_SHA=$ENGINE_SHA" --build-arg "BUILT_AT=$built_at" \
    -t "$engine_local" -f - "$state/engine-runtime" < "$here/images/backend-runtime.Dockerfile" \
    > "$state/engine-image.log" 2>&1
  engine_image="$engine_local"
  engine_image_receipt built image_config "$(docker image inspect --format '{{.Id}}' "$engine_image")"
  record backend-image-assembly pass
}

load_engine_image() {
  local source digest
  source=$(jq -er .source "$evidence/engine-image.json")
  digest=$(jq -er .digest "$evidence/engine-image.json")
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]]
  case "$source" in
    built)
      engine_image="$digest"
      engine_reference="patrol.invalid/global-backend@$digest"
      ;;
    published)
      engine_image="$registry@$digest"
      engine_reference="$engine_image"
      ;;
    *) return 1 ;;
  esac
}
