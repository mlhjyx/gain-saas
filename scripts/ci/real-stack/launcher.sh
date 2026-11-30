#!/usr/bin/env bash
# Hosted-only phases. Invoke from the trusted launcher checkout.
set -Eeuo pipefail
shopt -s inherit_errexit
export DOCKER_CONTEXT=default
unset DOCKER_HOST DOCKER_TLS_VERIFY DOCKER_CERT_PATH
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ ]]
scenario=${STACK_SCENARIO:-baseline}
case "$scenario" in
  baseline|sha|digest|migration|expired|outside|receiver|fake-ready|cleanup|recovery) ;;
  *) exit 2 ;;
esac
project="ci6a-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-$scenario"
label="ci.gain.real-stack=$project"
state="${RUNNER_TEMP:?}/$project"
evidence="${RUNNER_TEMP}/$project-evidence"
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
network="$project-work"
outside_network="$project-control"
saas="$state/saas"
engine="$state/engine"
minio_image="$project-minio:fixture"

node_image=docker.io/library/node@sha256:7702d8aa4d5910871692af4480eb3ba86f23047a6417a44d857d06c95d060d3f
pg_image=pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b
temporal_image=ghcr.io/mlhjyx/global-temporal-platform@sha256:01f0003a3c297e1840792fc5f98686a961e1b343cda88651ca18b21913539584
temporal_admin=docker.io/temporalio/admin-tools@sha256:dbc5fcd6ee8f0f4d808bf765af9a87dea9d8a283abfdcfbd2fc148496ba66107
smtp_image=axllent/mailpit@sha256:6abc8e633df15eaf785cfcf38bae48e66f64beecdc03121e249d0f9ec15f0707
redis_image=redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe
prisma_env=(-e PRISMA_QUERY_ENGINE_LIBRARY=/prisma/libquery_engine.so.node
  -e PRISMA_SCHEMA_ENGINE_BINARY=/prisma/schema-engine -e PRISMA_SKIP_POSTINSTALL_GENERATE=1)

record() {
  jq -cn --arg check "$1" --arg result "$2" --argjson at "$(date +%s)" \
    '{check:$check,result:$result,unix_seconds:$at}' >> "$evidence/checks.jsonl"
  printf '%s %s\n' "$1" "$2"
}

run_container() {
  local name=$1
  shift
  docker run --rm --name "$project-$name" --label "$label" --security-opt no-new-privileges "$@"
}

start() {
  local name=$1 net=$2
  shift 2
  docker run --detach --name "$project-$name" --label "$label" --network "$net" \
    --network-alias "$name" --dns 192.0.2.53 --security-opt no-new-privileges "$@" >/dev/null
  record "$name" started
}

await_ready() {
  local name=$1 started=$SECONDS
  shift
  while (( SECONDS < deadline )); do
    if timeout -k 1s 8s "$@" >/dev/null 2>&1; then
      record "$name" "ready_in_$((SECONDS-started))s"
      return
    fi
    sleep 2
  done
  record "$name" startup_timeout
  return 1
}

# timeout needs an executable. Probe functions use timeouts at their Docker calls.
await_local() {
  local name=$1 started=$SECONDS
  shift
  record "$name" observing
  local watched=
  case "$1" in
    probe) watched=$2 ;;
    temporal_cli|namespace_ready) watched=temporal ;;
    engine_health) watched=engine-api ;;
    redis_ping) watched=redis ;;
    poller) watched=engine-api ;;
  esac
  while (( SECONDS < deadline )); do
    if "$@"; then
      record "$name" "ready_in_$((SECONDS-started))s"
      return
    fi
    if [[ -n $watched ]] &&
        [[ $(timeout 3s docker inspect --format '{{.State.Running}}' "$project-$watched") != true ]]; then
      record "$name" process_exited
      return 1
    fi
    sleep 2
  done
  record "$name" startup_timeout
  return 1
}

fetch_prisma() {
  local artifact=$1 checksum=$2 commit=c2990dca591cba766e3b7ef5d9e8a84796e47ab7
  curl -fsSL --max-time 60 "https://binaries.prisma.sh/all_commits/$commit/debian-openssl-3.0.x/$artifact.gz" -o "$state/prisma/$artifact.gz"
  printf '%s  %s.gz\n' "$checksum" "$artifact" | (cd "$state/prisma" && sha256sum -c -)
  gzip -d "$state/prisma/$artifact.gz"
}

pull_image() {
  local image=$1
  echo "Public OCI pull $image"
  if ! docker pull "$image" >"$state/pull.log" 2>&1; then
    if grep -Eiq 'manifest unknown|not found' "$state/pull.log"; then record image-pull manifest_rejected; fi
    return 1
  fi
  docker image inspect --format '{{json .RepoDigests}} {{.Id}}' "$image" >> "$evidence/images.txt"
  record image-pull "$image"
}

prepare() {
  local saas_checkout=${SAAS_CHECKOUT:?} engine_checkout=${ENGINE_CHECKOUT:?}
  for name in SAAS_SHA ENGINE_SHA; do
    [[ ${!name} =~ ^[0-9a-f]{40}$ ]]
  done
  if [[ ${STACK_INPUT_MODE:-diagnostic} == patrol ]]; then
    [[ -z ${ENGINE_DIGEST:-} ]]
    [[ $(git -C "$saas_checkout" rev-parse HEAD^{tree}) == "${SAAS_TREE:?}" ]]
    [[ $(git -C "$engine_checkout" rev-parse HEAD^{tree}) == "${ENGINE_TREE:?}" ]]
    ENGINE_DIGEST=$(resolve_engine_digest)
  else
    [[ ${ENGINE_DIGEST:-} =~ ^sha256:[0-9a-f]{64}$ ]]
  fi
  local expected_saas=$SAAS_SHA
  [[ $scenario != sha ]] || expected_saas=$(printf '%040d' 0)
  if [[ $(git -C "$saas_checkout" rev-parse HEAD) != "$expected_saas" ]]; then
    record revisions rejected
    return 1
  fi
  [[ $(git -C "$engine_checkout" rev-parse HEAD) == "$ENGINE_SHA" ]]
  record revisions verified

  mkdir "$saas" "$engine"
  git -C "$saas_checkout" archive "$SAAS_SHA" | tar -x -C "$saas"
  git -C "$engine_checkout" archive "$ENGINE_SHA" | tar -x -C "$engine"
  local spec=packages/engine-client/src/openapi.json
  local contract_dir=packages/engine-client
  git -C "$saas_checkout" show "$SAAS_SHA:$spec" > "$state/saas-api.json"
  git -C "$saas_checkout" show "$SAAS_SHA:$contract_dir/engine-contract.lock.json" > "$state/contract-lock.json"
  jq -e '.schemaVersion == "engine-contract-pin/v1"' "$state/contract-lock.json" >/dev/null
  local pinned
  pinned=$(jq -er '.specDigest | gsub("-";"") | ascii_downcase' "$state/contract-lock.json")
  [[ $pinned == "$(sha256sum "$state/saas-api.json" | cut -d' ' -f1)" ]]
  git -C "$engine_checkout" show "$ENGINE_SHA:packages/contracts/openapi/openapi.json" > "$state/backend-api.json"
  jq -Sc . "$state/saas-api.json" > "$state/saas-api.canonical"
  jq -Sc . "$state/backend-api.json" | cmp -s "$state/saas-api.canonical" -
  git -C "$engine_checkout" ls-tree -r "$ENGINE_SHA" -- packages/contracts/events > "$evidence/event-tree.txt"
  test -s "$evidence/event-tree.txt"
  local saas_migrations backend_migrations
  saas_migrations=$(git -C "$saas_checkout" ls-tree -r -z --name-only "$SAAS_SHA" -- apps/server/prisma/migrations | grep -zc '/migration\.sql$')
  backend_migrations=$(git -C "$engine_checkout" ls-tree -r -z --name-only "$ENGINE_SHA" -- packages/db/prisma/migrations | grep -zc '/migration\.sql$')
  (( saas_migrations > 0 && backend_migrations > 0 ))
  jq -n --arg saas "$SAAS_SHA" --arg backend "$ENGINE_SHA" \
    --arg saasTree "$(git -C "$saas_checkout" rev-parse HEAD^{tree})" \
    --arg backendTree "$(git -C "$engine_checkout" rev-parse HEAD^{tree})" \
    --arg openapi "$(sha256sum "$state/saas-api.canonical" | cut -d' ' -f1)" \
    --arg events "$(sha256sum "$evidence/event-tree.txt" | cut -d' ' -f1)" \
    --arg pin "$(jq -er .specDigest "$state/contract-lock.json")" \
    --arg launcher "$(git -C "$here" rev-parse HEAD)" \
    --argjson saasMigrations "$saas_migrations" \
    --argjson backendMigrations "$backend_migrations" \
    '{saas:$saas,backend:$backend,saasTree:$saasTree,backendTree:$backendTree,launcher:$launcher,
      openapiCanonicalSha256:$openapi,eventsTreeListingSha256:$events,consumerPin:$pin,
      expectedMigrations:{saas:$saasMigrations,backend:$backendMigrations}}' > "$evidence/inputs.json"
  record contracts verified

  for image in "$node_image" "$pg_image" "$temporal_image" "$temporal_admin" "$smtp_image" "$redis_image"; do
    pull_image "$image"
  done

  # Fetch with only the lock file, on the public preparation network. No project
  # configuration, node_modules, lifecycle scripts, or checkout credentials.
  mkdir "$state"/{fetch,pnpm,store,prisma,empty}
  local mc_release=RELEASE.2025-08-13T08-35-41Z
  curl -fsSL --retry 2 --max-time 75 "https://github.com/minio/mc/releases/download/$mc_release/mc.linux-amd64.$mc_release" -o "$state/mc"
  echo '01f866e9c5f9b87c2b09116fa5d7c06695b106242d829a8bb32990c00312e891  mc' |
    (cd "$state" && sha256sum -c -)
  chmod 755 "$state/mc"
  record minio-client public_release_verified
  git -C "$saas_checkout" show "$SAAS_SHA:pnpm-lock.yaml" > "$state/fetch/pnpm-lock.yaml"
  curl -fsSL --max-time 60 https://registry.npmjs.org/pnpm/-/pnpm-11.16.0.tgz -o "$state/pnpm.tgz"
  local pnpm_integrity
  pnpm_integrity=$(openssl dgst -sha512 -binary "$state/pnpm.tgz" | openssl base64 -A)
  [[ $pnpm_integrity == 't2fpqY/IeuwPQtrvzQ6ElBws20XXPE4eaIYPsr39vgMqtZIQVHnl4Fwjf3QMil/9u7UjhXl93CKWdFobu4g+jQ==' ]]
  tar -xzf "$state/pnpm.tgz" -C "$state/pnpm" --strip-components=1
  fetch_prisma schema-engine 6c1dfdfe34538487b088fd21b3152147e1bd3c9d0c00b4fc6ecae40ceba83d8a
  fetch_prisma libquery_engine.so.node d380872cc8a17310c6ebb249dc000f4fcbfbbd51ddc36beb57b1ed0c54c6d610
  chmod 755 "$state/prisma/schema-engine"
  sha256sum "$state/mc" "$state/pnpm/bin/pnpm.cjs" "$state/prisma/"* | sed "s|$state/||" > "$evidence/toolchain.txt"
  run_container prefetch -u "$(id -u):$(id -g)" -e HOME=/tmp -w /fetch \
    -v "$state/pnpm:/pnpm:ro" -v "$state/fetch:/fetch" -v "$state/store:/store" \
    "$node_image" node /pnpm/bin/pnpm.cjs fetch --ignore-scripts --store-dir /store \
    --registry=https://registry.npmjs.org/ >"$state/prefetch.log" 2>&1
  record public-dependencies fetched
  # The recipe and build context belong to infrastructure. Never send a
  # candidate workspace or environment into this networked build.
  prepare_engine
  docker build --no-cache --label "$label" -f "$here/images/minio.Dockerfile" \
    -t "$minio_image" "$state/empty" >"$state/minio-build.log" 2>&1
  docker image inspect --format 'minio {{.Id}}' "$minio_image" >> "$evidence/images.txt"
  record minio-infrastructure built
}

build() {
  build_engine
  run_container build --network none --cap-drop ALL -u "$(id -u):$(id -g)" -e HOME=/tmp -w /workspace \
    -v "$saas:/workspace" -v "$state/pnpm:/pnpm:ro" -v "$state/store:/store" \
    -v "$state/prisma:/prisma:ro" "${prisma_env[@]}" "$node_image" bash -eu -c '
      printf "%s\n" "#!/bin/sh" '\''exec node /pnpm/bin/pnpm.cjs "$@"'\'' > /tmp/pnpm
      chmod 755 /tmp/pnpm
      export PATH=/tmp:$PATH
      pnpm install --offline --frozen-lockfile --store-dir /store
      pnpm db:generate
      pnpm build
      test -s apps/web/dist/index.html
    ' >"$state/saas-build.log" 2>&1
  record saas-build offline_pass
}

sample() {
  awk '/^MemTotal:/ {total=$2} /^MemAvailable:/ {print total-$2}' /proc/meminfo
  df -P -k "$RUNNER_TEMP" /var/lib/docker | awk 'NR>1{print $3, $4}'
}

sample_loop() {
  local ram workspace disk
  while :; do
    { read -r ram; read -r workspace; read -r disk; } < <(sample)
    printf '%s %s %s\n' "$ram" "$workspace" "$disk" >> "$evidence/capacity-kib.txt"
    sleep 2
  done
}

clean_workspace() {
  timeout -k 2s 85s bash -euc '
    root=$1
    # Remove credentials and transient runtime logs before large dependency trees.
    rm -rf -- "$root/fixtures" "$root/minio-data"
    rm -f -- "$root/"*.log
    local_pids=()
    for dir in saas saas-next engine store engine-store engine-runtime engine-cache; do
      rm -rf -- "$root/$dir" &
      local_pids+=("$!")
    done
    for pid in "${local_pids[@]}"; do wait "$pid"; done
    rm -rf -- "$root"
  ' -- "$state"
}

clean_docker_kind() {
  local kind=$1 budget=$2 found remaining rc=0 count=0 remaining_count=0
  local -a query remove ids
  case "$kind" in
    container) query=(ps -aq); remove=(rm -fv) ;;
    network) query=(network ls -q); remove=(network rm) ;;
    volume) query=(volume ls -q); remove=(volume rm) ;;
    image) query=(image ls -aq); remove=(image rm --no-prune) ;;
  esac
  if ! found=$(timeout -k 1s 4s docker "${query[@]}" --filter "label=$label" 2>/dev/null); then
    record "cleanup-$kind" inventory_failed
    return 1
  fi
  if [[ -n "$found" ]]; then
    mapfile -t ids <<< "$found"
    count=${#ids[@]}
    timeout -k 2s "$budget" docker "${remove[@]}" "${ids[@]}" >/dev/null 2>&1 || rc=$?
  fi
  if ! remaining=$(timeout -k 1s 4s docker "${query[@]}" --filter "label=$label" 2>/dev/null); then
    record "cleanup-$kind" "found=${count},removeExit=${rc},verification=unavailable"
    return 1
  fi
  if [[ -n "$remaining" ]]; then
    mapfile -t ids <<< "$remaining"
    remaining_count=${#ids[@]}
  fi
  record "cleanup-$kind" "found=${count},removeExit=${rc},remaining=${remaining_count}"
  # For the recovery bundles, a timed-out CLI can leave a completed removal
  # in the daemon. Other scenarios retain their strict command-exit check.
  (( remaining_count == 0 )) && [[ $rc == 0 || ( $scenario == recovery && $rc == 124 ) ]]
}

finalize() {
  set +e
  local failed=false container
  if [[ -d "$state" ]]; then
    while read -r container; do
      [[ -n "$container" ]] || continue
      timeout -k 1s 2s docker inspect --format '{{.Name}} {{.Image}} running={{.State.Running}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' \
        "$container" >> "$evidence/container-state.txt" 2>/dev/null
      timeout -k 1s 2s docker logs --tail 180 "$container" 2>&1 |
        sed -E 's/\x1b\[[0-9;]*[a-zA-Z]//g' |
        grep -oE '\b(P30[0-9]{2}|[A-Z0-9]+(_[A-Z0-9]+)+_(UNAVAILABLE|INVALID|FAILED|MISMATCH|DENIED|REQUIRED|UNPROVEN)|MODULE_NOT_FOUND|ERR_[A-Z_]+|EACCES|ECONNREFUSED|ENOENT)\b' |
        sort -u | head -60 >> "$evidence/diagnostic-codes.txt"
    done < <(timeout 6s docker ps -aq --filter "label=$label")
    for log in "$state/"*.log; do
      [[ -f "$log" ]] || continue
      grep -oE '\b(P30[0-9]{2}|ERR_PNPM_[A-Z0-9_]+|LOCKED_METADATA_[A-Z_]+|TS[0-9]{4}|ECONNREFUSED|EACCES|CERT_HAS_EXPIRED|MODULE_NOT_FOUND)\b' "$log" |
        sort -u | head -30 | sed "s/^/${log##*/} /" >> "$evidence/diagnostic-codes.txt"
    done
    if [[ -f $state/engine-build.log ]] && [[ ! -s $evidence/engine-image.json ]]; then
      grep -E '^PATROL_BACKEND_BUILD_(STEP|EXIT) [0-9]+$' "$state/engine-build.log" |
        tail -20 >> "$evidence/diagnostic-codes.txt"
      grep -oE "Cannot find module '[a-zA-Z0-9@_./+-]{1,180}'" "$state/engine-build.log" |
        sort -u | head -12 >> "$evidence/diagnostic-codes.txt"
    fi
    if [[ -f $state/engine-image.log ]] && [[ ! -s $evidence/engine-image.json ]]; then
      grep -oEi 'failed to resolve source metadata|pull access denied|no space left on device|error checking context' \
        "$state/engine-image.log" | sort -u >> "$evidence/diagnostic-codes.txt"
    fi
    local -a containers
    mapfile -t containers < <(timeout 6s docker ps -aq --filter "label=$label")
    if (( ${#containers[@]} )); then
      timeout -k 1s 5s docker stats --no-stream --format '{{.Name}} net={{.NetIO}}' "${containers[@]}" \
        > "$evidence/network-traffic.txt" 2>/dev/null
    fi
    clean_docker_kind container 20s || failed=true
    clean_docker_kind network 10s || failed=true
    clean_docker_kind volume 8s || failed=true
    local image_budget=15s
    # A recovery run builds two full SaaS images in addition to MinIO.
    if [[ $scenario == recovery ]]; then image_budget=45s; fi
    clean_docker_kind image "$image_budget" || failed=true
    record docker-cleanup "$([[ $failed == true ]] && echo failed || echo clean)"
    if ! clean_workspace; then
      record workspace-cleanup failed
      failed=true
    fi
  fi
  [[ ! -e "$state" ]] || failed=true
  record cleanup "$([[ $failed == true ]] && echo failed || echo clean)"
  jq -n --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" --arg scenario "$scenario" \
    --arg outcome "${STACK_OUTCOME:-unknown}" --arg inputFailure "${STACK_INPUT_FAILURE:-}" --argjson cleanup "$failed" \
    --slurpfile checks "$evidence/checks.jsonl" \
    '{run:$run,attempt:$attempt,scenario:$scenario,outcome:$outcome,cleanupFailed:$cleanup,
      failurePhase:(if $inputFailure != "" then $inputFailure
        else ($checks | map(select(.result=="failed" and (.check | IN("prepare","build","migrate","run","scenarios","business-scenarios","recovery")))) | last | .check)
        end),
      checks:$checks}' > "$evidence/receipt.json"
  if [[ -s "$evidence/capacity-kib.txt" ]]; then
    awk 'NR==1{ram0=$1;work0=$2;disk0=$4;workfree=$3;diskfree=$5}
      {if($1>ram)ram=$1;if($2>work)work=$2;if($4>disk)disk=$4;if($3<workfree)workfree=$3;if($5<diskfree)diskfree=$5}
      END{printf "samples=%d peak_host_ram=%d ram_delta=%d workspace_disk_delta=%d docker_disk_delta=%d workspace_free_min=%d docker_free_min=%d\n", NR,ram,ram-ram0,work-work0,disk-disk0,workfree,diskfree}' \
      "$evidence/capacity-kib.txt" | tee "$evidence/peak-kib.txt"
  fi
  [[ $failed == false ]]
}

phase=${1:?phase required}
mkdir -p "$evidence"
if [[ $phase == finalize ]]; then
  finalize
  exit
fi
case "$phase" in prepare|build|migrate|run|scenarios|business-scenarios|recovery) ;; *) exit 2 ;; esac
if [[ $phase == prepare ]]; then
  mkdir -m 700 "$state"
fi
[[ -d "$state" ]]
if [[ $phase == run && ${STACK_RUN_BOUNDED:-0} != 1 ]]; then
  remaining=$((295 - $(date +%s) + $(cat "$state/startup")))
  if (( remaining <= 0 )); then
    record run startup_budget_exhausted
    exit 1
  fi
  export STACK_RUN_BOUNDED=1
  exec timeout -k 3s "${remaining}s" bash "$0" run
fi
record "$phase" begin
sample_loop &
sampler=$!
finish_phase() {
  local rc=$?
  trap - EXIT
  kill "$sampler" 2>/dev/null || true
  wait "$sampler" 2>/dev/null || true
  record "$phase" "$([[ $rc == 0 ]] && echo pass || echo failed)"
  exit "$rc"
}
trap finish_phase EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
source "$here/engine.sh"
if [[ $phase == migrate || $phase == run || $phase == scenarios || $phase == business-scenarios || $phase == recovery ]]; then load_engine_image; fi
source "$here/stack.sh"
if [[ $scenario == recovery ]]; then
  source "$here/../recovery/drill.sh"
  case "$phase" in
    prepare) recovery_prepare ;;
    build) recovery_build ;;
    business-scenarios) business_scenarios ;;
    *) "$phase" ;;
  esac
else
  [[ $phase != recovery ]]
  case "$phase" in
    business-scenarios) business_scenarios ;;
    *) "$phase" ;;
  esac
fi
