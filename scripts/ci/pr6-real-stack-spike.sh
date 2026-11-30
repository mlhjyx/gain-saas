#!/usr/bin/env bash
set -euo pipefail

saas=$1
engine=$2
project="pr6-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
state=$(mktemp -d "${RUNNER_TEMP:?}/${project}.XXXX")
chmod 755 "$state"
network="$project-business"
canary_net="$project-canary"
begin=$SECONDS
stage=inventory
apps=()
declare -A service_started
node_image=docker.io/library/node@sha256:7702d8aa4d5910871692af4480eb3ba86f23047a6417a44d857d06c95d060d3f
engine_sha=dff3f75912163160cdcfad1393b9bd52414176bc
engine_image=ghcr.io/mlhjyx/global-backend@sha256:b6d27868350e28cdeab0dc0a7f3f708c78d828f18771271074a9f84fd2e2bc68
pg_image=pgvector/pgvector@sha256:ccc6e83d6e35e931dc7c5def2022729d5a6c370318d099181995567ff1fb4d6b
temporal_image=temporalio/auto-setup@sha256:b1edc1e20002d958c8182f2ae08dee877a125083683a627a44917683419ba6a8
smtp_image=axllent/mailpit@sha256:6abc8e633df15eaf785cfcf38bae48e66f64beecdc03121e249d0f9ec15f0707
redis_image=redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe
root=$(docker info --format '{{.DockerRootDir}}')

capacity() {
  awk '/^MemTotal:/ {total=$2} /^MemAvailable:/ {print total-$2, $2}' /proc/meminfo
  df -k --output=used,avail "$saas" "$root" | tail -n +2
}

sample() {
  local used available os_used os_available docker_used docker_available
  { read -r used available
    read -r os_used os_available
    read -r docker_used docker_available
  } < <(capacity)
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$SECONDS" "$used" "$available" "$os_used" "$os_available" "$docker_used" "$docker_available" >> "$state/samples"
}

sample_loop() {
  while true; do
    sample
    sleep 2
  done
}

finish() {
  local rc=$?
  trap - EXIT
  set +e
  kill "$sampler" 2>/dev/null
  wait "$sampler" 2>/dev/null
  sample
  echo "FINAL stage=$stage rc=$rc wall_s=$((SECONDS-begin))"
  awk 'NR==1 {ram0=$2; work0=$4; docker0=$6; workfree=$5; dockerfree=$7}
    {if ($2>ram) ram=$2; if ($4>work) work=$4; if ($6>disk) disk=$6;
     if ($5<workfree) workfree=$5; if ($7<dockerfree) dockerfree=$7}
    END {printf "CAPACITY_KIB baseline_ram_used=%d peak_ram_used=%d peak_ram_delta=%d peak_workspace_disk_delta=%d min_workspace_disk_free=%d peak_docker_disk_delta=%d min_docker_disk_free=%d samples=%d\n",ram0,ram,ram-ram0,work-work0,workfree,disk-docker0,dockerfree,NR}' "$state/samples"
  for name in "${apps[@]}"; do
    docker inspect --format 'STATE {{.Name}} running={{.State.Running}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' "$name"
  done
  docker stats --no-stream --format 'CONTAINER {{.Name}} memory={{.MemUsage}} net={{.NetIO}}' "${apps[@]}"
  # Only a fixed list of machine diagnostic codes can reach the public job log.
  for role in engine-api engine-worker saas-api saas-worker; do
    echo "DIAGNOSTIC_CODES service=$role"
    docker logs "$project-$role" 2>&1 | python3 -c '
import re, sys
data = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", sys.stdin.read())
codes = re.findall(r"\b(?:RUNTIME|WORKER|TEMPORAL|OUTBOX|AUTH|GATEWAY|PLATFORM|DATABASE|APP_DATABASE|API_BIND|PII|LEASE|S3|ERR)_[A-Z_]{4,}\b", data)
codes += re.findall(r"\b(?:TypeError|SyntaxError|ReferenceError|RangeError|ZodError|PrismaClientInitializationError|MODULE_NOT_FOUND|EROFS|EACCES|ENOENT|EADDRNOTAVAIL|EADDRINUSE|ECONNREFUSED|ERR_REQUIRE_ESM)\b", data)
print("codes=" + ",".join(sorted(set(codes))[:40]))
for ln in data.splitlines()[-90:]:
    if "配置无效" in ln:
        print("config-fields=" + ",".join(re.findall(r"\b[A-Z][A-Z0-9_]+(?=:)", ln)))
    if "Cannot find module" in ln:
        m = re.search(r"Cannot find module [\x27\x22]([/@a-zA-Z0-9._-]+)[\x27\x22]", ln)
        if m and len(m[1]) < 160:
            print("missing-module=" + m[1])
    if "Error:" in ln:
        for phrase in ("judge routing", "runtime image", "requires NODE_ENV", "read-only file system", "private key", "secretOrPrivateKey", "Cannot read properties", "cannot access", "does not provide an export"):
            if phrase in ln:
                print("error-class=" + phrase)
    for p in re.findall(r"(?:/workspace/apps/server/dist|/app/apps/api/dist|/app/runtime-entrypoint\.mjs|/app/runtime-image-verifier\.mjs)[a-zA-Z0-9/_-]*(?:\.js)?(?::\d+:\d+)", ln):
        print("frame=" + p)
' | head -42
  done
  for name in "${apps[@]}"; do docker rm -fv "$name" >/dev/null 2>&1; done
  docker network rm "$network" "$canary_net" >/dev/null 2>&1
  rm -r "$state"
  exit "$rc"
}

sample
sample_loop &
sampler=$!
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
echo "RUNNER image=${ImageOS:-unknown} release=${ImageVersion:-unknown}"
uname -sm
lscpu | sed -n '/^CPU(s):/p; /^Model name:/p'
free -m
df -h "$saas" "$root"
echo "SAAS_SHA $(git -C "$saas" rev-parse HEAD)"
echo "BACKEND_SHA $(git -C "$engine" rev-parse HEAD)"
test "$(git -C "$engine" rev-parse HEAD)" = "$engine_sha"
test "$(git -C "$saas" rev-parse HEAD)" = "$(jq -r .pull_request.head.sha "$GITHUB_EVENT_PATH")"
# The consumer generator serializes the document with a final newline.
git -C "$engine" show HEAD:packages/contracts/openapi/openapi.json > "$state/engine-openapi.json"
node "$saas/packages/engine-client/scripts/verify-pin.mjs"
jq -S . "$state/engine-openapi.json" > "$state/engine-openapi-normalized.json"
jq -S . "$saas/packages/engine-client/src/openapi.json" | cmp "$state/engine-openapi-normalized.json" -

timed() {
  local label=$1 t=$SECONDS rc=0
  shift
  stage=$label
  echo "START $label elapsed_s=$((t-begin))"
  "$@" || rc=$?
  echo "END $label seconds=$((SECONDS-t)) rc=$rc"
  return "$rc"
}

for image in "$node_image" "$engine_image" "$pg_image" "$temporal_image" "$smtp_image" "$redis_image"; do
  timed "pull-$image" docker pull "$image"
done
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$engine_image")" = "$engine_sha"

# Fetch only public inputs. The fetch directory has no candidate scripts or config.
mkdir "$state/fetch" "$state/pnpm" "$state/store" "$state/prisma" "$state/empty"
cp "$saas/pnpm-lock.yaml" "$state/fetch/"
fetch_pnpm() {
  curl -fsSL --retry 2 --max-time 60 https://registry.npmjs.org/pnpm/-/pnpm-11.16.0.tgz |
    tar -xz -C "$state/pnpm" --strip-components=1
  local ref=c2990dca591cba766e3b7ef5d9e8a84796e47ab7
  for artifact in schema-engine libquery_engine.so.node; do
    curl -fsSL --retry 2 --max-time 60 "https://binaries.prisma.sh/all_commits/$ref/debian-openssl-3.0.x/$artifact.gz" |
      gzip -dc > "$state/prisma/$artifact"
  done
  chmod 755 "$state/prisma/schema-engine"
}
timed fetch-toolchain fetch_pnpm

timed fetch-saas-lock docker run --rm --name "$project-fetch" \
  -u "$(id -u):$(id -g)" -e HOME=/tmp -w /fetch \
  -v "$state/pnpm:/pnpm:ro" -v "$state/fetch:/fetch" -v "$state/store:/store" \
  "$node_image" node /pnpm/bin/pnpm.cjs fetch --ignore-scripts --store-dir /store --registry=https://registry.npmjs.org/

minio_image="$project-minio:spike"
timed build-minio docker build --no-cache --file "$engine/infra/testing/manufacturer-minio.Dockerfile" --tag "$minio_image" "$state/empty"

saas_mounts=(-v "$saas:/workspace" -v "$state/pnpm:/pnpm:ro" -v "$state/store:/store" -v "$state/prisma:/prisma:ro")
prisma_env=(-e PRISMA_QUERY_ENGINE_LIBRARY=/prisma/libquery_engine.so.node -e PRISMA_SCHEMA_ENGINE_BINARY=/prisma/schema-engine -e PRISMA_SKIP_POSTINSTALL_GENERATE=1)
timed build-saas-offline docker run --rm --name "$project-build" --network none \
  -u "$(id -u):$(id -g)" -e HOME=/tmp -w /workspace "${saas_mounts[@]}" "${prisma_env[@]}" \
  "$node_image" bash -eu -c '
    cat > /tmp/pnpm << "PNPM"
#!/bin/sh
exec node /pnpm/bin/pnpm.cjs "$@"
PNPM
    chmod 755 /tmp/pnpm
    export PATH=/tmp:$PATH
    pnpm install --offline --frozen-lockfile --store-dir /store
    pnpm db:generate
    pnpm build
  '
test -f "$saas/apps/web/dist/index.html"

stage=network
docker network create --internal --ipv6=false -o com.docker.network.bridge.gateway_mode_ipv4=isolated "$network" >/dev/null
docker network create --internal --ipv6=false -o com.docker.network.bridge.gateway_mode_ipv4=isolated "$canary_net" >/dev/null

start() {
  local name=$1 net=$2
  shift 2
  service_started[$name]=$SECONDS
  docker run --detach --name "$project-$name" --network "$net" --network-alias "$name" \
    --dns 192.0.2.53 --label "ci.pr6.run=$project" --security-opt no-new-privileges "$@" >/dev/null
  apps+=("$project-$name")
}

await_ready() {
  local name=$1 limit=$2 start_at=$SECONDS
  shift 2
  until "$@" >/dev/null 2>&1; do
    local watched=
    case "$name" in
      saas-live|saas-db-engine|web-static) watched=saas-api ;;
      engine-*) watched=engine-api ;;
    esac
    if [[ -n "$watched" ]] && [[ $(docker inspect --format "{{.State.Running}}" "$project-$watched") == false ]]; then
      echo "READINESS service=$name process_exited elapsed_s=$((SECONDS-begin))"
      return 1
    fi
    if (( SECONDS - start_at >= limit )); then
      echo "READINESS service=$name timeout_s=$limit"
      return 1
    fi
    sleep 2
  done
  local service=$name
  case "$name" in
    saas-live|saas-db-engine|web-static) service=saas-api ;;
    engine-*) service=engine-api ;;
    temporal-namespace) service=temporal ;;
    outside-control) service=outside ;;
  esac
  local launched=${service_started[$service]:-$start_at}
  echo "READINESS service=$name seconds=$((SECONDS-start_at)) since_start_s=$((SECONDS-launched)) elapsed_s=$((SECONDS-begin))"
}

spike_db="${project//-/_}"
bdb="${spike_db}_engine"
sdb="${spike_db}_saas"
tdb="${spike_db}_temporal"
bucket="$project-artifacts"
db_pass=$(openssl rand -hex 18)
engine_owner_pass=$(openssl rand -hex 18)
app_pass=$(openssl rand -hex 18)
relay_pass=$(openssl rand -hex 18)
worker_pass=$(openssl rand -hex 18)
wire_pass=$(openssl rand -hex 18)
saas_pass=$(openssl rand -hex 18)
t_pass=$(openssl rand -hex 18)
minio_pass=$(openssl rand -hex 18)
# Only this run's clients trust the certificate used by the two local fixtures.
mkdir "$state/minio-tls"
openssl req -x509 -nodes -newkey rsa:2048 -days 1 -subj /CN=identity-tls \
  -addext subjectAltName=DNS:identity-tls,DNS:minio \
  -keyout "$state/minio-tls/private.key" -out "$state/minio-tls/public.crt" >/dev/null 2>&1
chmod 644 "$state/minio-tls/public.crt"
stage=infra
start pg "$network" -e POSTGRES_PASSWORD="$db_pass" "$pg_image"
await_ready pg 60 docker exec "$project-pg" pg_isready -h 127.0.0.1 -U postgres
docker exec -i "$project-pg" psql -q -v ON_ERROR_STOP=1 -U postgres <<SQL
CREATE ROLE global LOGIN SUPERUSER PASSWORD '$engine_owner_pass';
CREATE DATABASE "$bdb" OWNER global;
CREATE DATABASE "$sdb";
CREATE ROLE pr6_temporal LOGIN PASSWORD '$t_pass';
CREATE DATABASE "$tdb" OWNER pr6_temporal;
CREATE DATABASE "${tdb}_visibility" OWNER pr6_temporal;
SQL
docker exec "$project-pg" psql -At -U postgres -d "$bdb" -c 'SHOW server_version'
start temporal "$network" -e DB=postgres12 -e DB_PORT=5432 -e POSTGRES_SEEDS=pg \
  -e POSTGRES_USER=pr6_temporal -e POSTGRES_PWD="$t_pass" \
  -e SKIP_DB_CREATE=true -e DBNAME="$tdb" -e VISIBILITY_DBNAME="${tdb}_visibility" -e DEFAULT_NAMESPACE="$project" -e BIND_ON_IP=0.0.0.0 "$temporal_image"
start minio "$network" -e MINIO_ROOT_USER=spike-minio -e MINIO_ROOT_PASSWORD="$minio_pass" \
  -v "$state/minio-tls:/certs:ro" "$minio_image" server --certs-dir /certs /data
start smtp "$network" "$smtp_image"
start redis "$network" "$redis_image"
start outside "$canary_net" "$node_image" node -e 'require("node:http").createServer((q,s)=>s.end("canary")).listen(8080,"0.0.0.0")'

probe() {
  docker run --rm --name "$project-probe" --network "$1" --dns 192.0.2.53 \
    -e NODE_EXTRA_CA_CERTS=/ca.pem -v "$state/minio-tls/public.crt:/ca.pem:ro" "$node_image" node -e '
    fetch(process.argv[1], {signal:AbortSignal.timeout(1200)})
      .then(async res => { if (!res.ok) process.exit(1); const body = await res.text();
        if (process.argv[2] && body !== process.argv[2]) process.exit(1); })
      .catch(error => { console.error(error.cause?.code || error.name); process.exit(2); });' "$2" "${3:-}"
}

stage=network-probes
await_ready minio 60 probe "$network" https://minio:9000/minio/health/ready
await_ready smtp 30 probe "$network" http://smtp:8025/api/v1/messages
await_ready redis 30 docker exec "$project-redis" redis-cli ping
await_ready outside-control 30 probe "$canary_net" http://outside:8080 canary
outside_ip=$(docker inspect --format "{{(index .NetworkSettings.Networks \"$canary_net\").IPAddress}}" "$project-outside")
deny_rc=0
probe "$network" "http://$outside_ip:8080" || deny_rc=$?
test "$deny_rc" = 2
docker run --rm --network "$network" --dns 192.0.2.53 "$node_image" node -e '
  const net=require("node:net");
  const socket=net.connect(1025,"smtp");
  socket.setTimeout(2500);
  socket.on("data", data => {socket.destroy(); if(!String(data).startsWith("220 ")) process.exitCode=1;});
  socket.on("timeout", () => {socket.destroy(); process.exitCode=1;});
  socket.on("error", () => {process.exitCode=1;});'
echo "NETWORK_PROBE cross_bridge=blocked same_network_smtp_banner=reachable actual_mail_sent=0"
await_ready temporal 100 docker exec "$project-temporal" temporal operator cluster health --address temporal:7233
await_ready temporal-namespace 30 docker exec "$project-temporal" temporal operator namespace describe --address temporal:7233 --namespace "$project"

b_db_owner="postgresql://global:$engine_owner_pass@pg:5432/$bdb"
s_db_owner="postgresql://postgres:$db_pass@pg:5432/$sdb"
b_url="postgresql://app_user:$app_pass@pg:5432/$bdb"
s_url="postgresql://gain_saas_app:$saas_pass@pg:5432/$sdb"
relay_url="postgresql://pr6_relay:$relay_pass@pg:5432/$bdb"
worker_url="postgresql://pr6_worker:$worker_pass@pg:5432/$bdb"
wire_url="postgresql://pr6_wire:$wire_pass@pg:5432/$bdb"
prisma() {
  docker run --rm --network "$network" --dns 192.0.2.53 -u "$(id -u):$(id -g)" \
    -e HOME=/tmp -e DATABASE_URL="$1" "${prisma_env[@]}" -w /workspace \
    -v "$saas:/workspace:ro" -v "$engine/packages/db/prisma:/engine-schema:ro" -v "$state/prisma:/prisma:ro" \
    "$node_image" apps/server/node_modules/prisma/build/index.js migrate deploy --schema "$2"
}
timed migrate-saas prisma "$s_db_owner" /workspace/apps/server/prisma/schema.prisma
timed migrate-engine prisma "$b_db_owner" /engine-schema/schema.prisma
stage=principals
docker exec "$project-pg" psql -At -U postgres -d "$bdb" -c "SELECT extversion FROM pg_extension WHERE extname='vector'"
docker exec -i "$project-pg" psql -q -v ON_ERROR_STOP=1 -U postgres -d "$bdb" <<SQL
ALTER ROLE app_user PASSWORD '$app_pass';
CREATE ROLE pr6_relay LOGIN PASSWORD '$relay_pass' IN ROLE runtime_outbox_relay_worker;
CREATE ROLE pr6_worker LOGIN PASSWORD '$worker_pass' IN ROLE runtime_customer_worker_ops;
CREATE ROLE pr6_wire LOGIN PASSWORD '$wire_pass' IN ROLE app_user, runtime_worker;
CREATE ROLE pr6_api_lease LOGIN PASSWORD '$relay_pass' IN ROLE runtime_api;
CREATE ROLE pr6_relay_lease LOGIN PASSWORD '$relay_pass' IN ROLE runtime_outbox_relay;
CREATE ROLE pr6_worker_lease LOGIN PASSWORD '$worker_pass' IN ROLE runtime_worker;
SQL
docker exec -i "$project-pg" psql -q -v ON_ERROR_STOP=1 -U postgres -d "$sdb" <<SQL
ALTER ROLE gain_saas_app LOGIN PASSWORD '$saas_pass';
SQL

stage=artifact-bucket
docker run --rm --network "$network" --dns 192.0.2.53 --entrypoint node -w /app/apps/api \
  -e BUCKET="$bucket" -e SPIKE_MINIO_PASSWORD="$minio_pass" \
  -e NODE_EXTRA_CA_CERTS=/ca.pem -v "$state/minio-tls/public.crt:/ca.pem:ro" "$engine_image" -e '
    const {S3Client,CreateBucketCommand}=require("@aws-sdk/client-s3");
    const client=new S3Client({endpoint:"https://minio:9000",region:"us-east-1",forcePathStyle:true,
      credentials:{accessKeyId:"spike-minio",secretAccessKey:process.env.SPIKE_MINIO_PASSWORD}});
    client.send(new CreateBucketCommand({Bucket:process.env.BUCKET}))
      .catch(err=>{console.error(err.name);process.exitCode=1;});'
stage=synthetic-identity
jwt_key=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)
seed=$(openssl rand -hex 32)
ops_seed=$(openssl rand -hex 32)
issuer=https://identity-tls:4443
docker network inspect "$network" --format 'NETWORK internal={{.Internal}} ipv6={{.EnableIPv6}}'
# Allocate the Engine IP before starting it. The managed runtime rejects a wildcard bind.
engine_ip=$(docker network inspect "$network" | jq -r '.[0].IPAM.Config[0].Subnet' | python3 -c 'import sys,ipaddress; print(ipaddress.ip_network(sys.stdin.read().strip())[-3])')
saas_env=(-e NODE_ENV=production -e HOST=0.0.0.0 -e PORT=4020 -e DATABASE_URL="$s_url" -e APP_DATABASE_URL="$s_url"
  -e ENGINE_ORIGIN="http://engine-api:3000" -e ENGINE_JWT_PRIVATE_KEY="$jwt_key" -e ENGINE_JWT_KEY_ID=pr6-identity
  -e ENGINE_JWT_ISSUER="$issuer" -e SESSION_SECRET="$seed" -e OPS_SESSION_SECRET="$ops_seed"
  -e PLATFORM_AUTHORITY_MODE=internal_db
  -e LEGACY_EXECUTION_BUDGET_MODE=bypass -e TEMPORAL_ADDRESS=temporal:7233 -e TEMPORAL_NAMESPACE="$project"
  -e EVENT_CONSUMER_ENABLED=true -e OUTREACH_SEND_ENABLED=false -e SPA_DIST_DIR=apps/web/dist)
saas_runtime=(-u "$(id -u):$(id -g)" -w /workspace -v "$saas:/workspace:ro"
  -e PRISMA_QUERY_ENGINE_LIBRARY=/prisma/libquery_engine.so.node -v "$state/prisma:/prisma:ro")
b_env=(-e APP_ENVIRONMENT=production -e APP_DATABASE_URL="$b_url" -e RUNTIME_IMAGE_REFERENCE="$engine_image" -e API_BIND_HOST="$engine_ip"
  -e AUTH_JWKS_URI="$issuer/.well-known/jwks.json" -e AUTH_ISSUER="$issuer" -e AUTH_AUDIENCE=global-backend
  -e 'AUTH_ROLE_SCOPE_MAP_JSON={"saas-admin":["acquisition:read"],"saas-member":["acquisition:read"],"saas-event-consumer":["acquisition:read","personal-data:read","acquisition:event:ack"]}'
  -e NODE_EXTRA_CA_CERTS=/run/spike/tls-cert.pem -v "$state/minio-tls/public.crt:/run/spike/tls-cert.pem:ro"
  -e MODEL_GATEWAY_URL="$issuer/v1" -e MODEL_GATEWAY_KEY="$seed" -e MODEL_TIMEOUT_MS=3000
  -e MODEL_ACQUISITION_REASONING_MODEL=deepseek-v4-pro
  -e PII_KEYRING_JSON="{\"activeKeyId\":\"spike\",\"keys\":{\"spike\":\"$seed\"}}" -e OUTREACH_DNC_HMAC_PEPPER="$seed" -e DATA_PROCESSOR_JURISDICTION=US
  -e TEMPORAL_ADDRESS=temporal:7233 -e TEMPORAL_NAMESPACE="$project" -e REDIS_URL=redis://redis:6379
  -e PLATFORM_AUTHORITY_MODE=internal_db -e LEGACY_EXECUTION_BUDGET_MODE=bypass
  -e GENERIC_OPERATION_ARTIFACT_S3_ENDPOINT=https://minio:9000 -e GENERIC_OPERATION_ARTIFACT_S3_BUCKET="$bucket" -e GENERIC_OPERATION_ARTIFACT_S3_REGION=us-east-1
  -e GENERIC_OPERATION_ARTIFACT_S3_ACCESS_KEY=spike-minio -e GENERIC_OPERATION_ARTIFACT_S3_SECRET_KEY="$minio_pass"
  -e GENERIC_OPERATION_ARTIFACT_S3_FORCE_PATH_STYLE=true)
stage=apps
# Local TLS fixture forwards only the public JWKS and answers model health.
start identity-tls "$network" -u "$(id -u):$(id -g)" \
  -v "$state/minio-tls/public.crt:/run/spike/tls-cert.pem:ro" -v "$state/minio-tls/private.key:/run/spike/tls-key.pem:ro" \
  -e SPIKE_MODEL_CREDENTIAL="$seed" "$node_image" node -e '
    const fs=require("node:fs");
    require("node:https").createServer({
      key:fs.readFileSync("/run/spike/tls-key.pem"), cert:fs.readFileSync("/run/spike/tls-cert.pem")
    }, async (req,res)=>{
      if (req.method === "GET" && req.url === "/v1/models" &&
          req.headers.authorization === "Bearer " + process.env.SPIKE_MODEL_CREDENTIAL) {
        res.writeHead(200, {"Content-Type":"application/json"}).end(JSON.stringify({data:[]}));
        return;
      }
      if (req.method !== "GET" || req.url !== "/.well-known/jwks.json") { res.writeHead(404).end(); return; }
      try {
        const jwks=await fetch("http://saas-api:4020/.well-known/jwks.json", {signal:AbortSignal.timeout(2000)});
        res.writeHead(jwks.status, {"Content-Type":"application/json"}).end(await jwks.text());
      } catch { res.writeHead(503).end(); }
    }).listen(4443,"0.0.0.0");'
start saas-api "$network" "${saas_runtime[@]}" "${saas_env[@]}" "$node_image" apps/server/dist/main.js
start saas-worker "$network" "${saas_runtime[@]}" "${saas_env[@]}" "$node_image" apps/server/dist/worker.js
start engine-api "$network" --ip "$engine_ip" "${b_env[@]}" -e OUTBOX_RELAY_DATABASE_URL="$relay_url" \
  -e RUNTIME_API_LEASE_DATABASE_URL="postgresql://pr6_api_lease:$relay_pass@pg:5432/$bdb" \
  -e RUNTIME_OUTBOX_RELAY_LEASE_DATABASE_URL="postgresql://pr6_relay_lease:$relay_pass@pg:5432/$bdb" "$engine_image" api
start engine-worker "$network" "${b_env[@]}" -e CUSTOMER_WORKER_OPS_DATABASE_URL="$worker_url" \
  -e SITE_BUILD_PROVIDER_WIRE_DATABASE_URL="$wire_url" -e RUNTIME_WORKER_LEASE_DATABASE_URL="postgresql://pr6_worker_lease:$worker_pass@pg:5432/$bdb" "$engine_image" customer-worker
app_failed=0
stage=application-egress
for role in saas-api saas-worker engine-api engine-worker; do
  if docker exec "$project-$role" node -e '
    const net=require("node:net");
    function open(host, port) {
      return new Promise(resolve => {
        const socket=net.connect(port,host);
        socket.setTimeout(1250);
        const settle=(value)=>{socket.destroy();resolve(value);};
        socket.on("connect",()=>settle(true));
        socket.on("timeout",()=>settle(false));
        socket.on("error",()=>settle(false));
      });
    }
    Promise.all([open(process.argv[1],8080),open("smtp",1025)])
      .then(([outside,inside])=>{if(outside || !inside)process.exitCode=1;});' "$outside_ip"
    then
      echo "NETWORK_PROBE service=$role cross_bridge=blocked same_network_smtp=reachable"
    else
      echo "NETWORK_PROBE service=$role result=failed"
      app_failed=1
    fi
done
stage=application-readiness
await_ready saas-live 45 probe "$network" http://saas-api:4020/health/live || app_failed=1
await_ready web-static 30 probe "$network" http://saas-api:4020/auth/login || app_failed=1
engine_health=http://engine-api:3000/api/v1/health
await_ready engine-live 45 probe "$network" "$engine_health/live" || app_failed=1
await_ready engine-db 45 probe "$network" "$engine_health/db" || app_failed=1
await_ready saas-db-engine 45 docker exec "$project-saas-api" node -e '
  fetch("http://127.0.0.1:4020/health/ready").then(r=>r.json()).then(x=>{if(x.status!=="ok")process.exit(1)}).catch(()=>process.exit(1));' || app_failed=1
stage=managed-readiness
if ! await_ready engine-managed-ready 45 probe "$network" "$engine_health/ready"; then
  docker run --rm --network "$network" --dns 192.0.2.53 "$node_image" node -e '
    fetch(process.argv[1], {signal:AbortSignal.timeout(2000)}).then(async r => {
      const data=await r.json();
      const machineCode = x => typeof x==="string" && /^[A-Z_]+$/.test(x) ? x : undefined;
      const status = x => ["ok","failed","unavailable","optional","not_ready","ready"].includes(x) ? x : undefined;
      const components = Object.fromEntries(Object.entries(data.components ?? {})
        .filter(([name]) => /^[a-z_]+$/.test(name))
        .map(([name,v]) => [name,{status:status(v.status),code:machineCode(v.code)}]));
      console.log("ENGINE_READINESS", JSON.stringify({http:r.status,status:status(data.status),components}));
    }).catch(() => process.exitCode=1);' "$engine_health/ready"
  exit 1
fi
test "$app_failed" = 0
echo "CAPACITY_SMOKE completed; business journeys and worker poll require separate evidence"
