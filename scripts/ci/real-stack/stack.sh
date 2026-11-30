# shellcheck shell=bash
# Functions sourced by launcher.sh on a hosted runner.
uid_gid="$(id -u):$(id -g)"
issuer=https://identity:4443
db_prefix="${project//-/_}"
bdb="${db_prefix}_engine"
sdb="${db_prefix}_saas"
site_bucket="$project-site"
artifact_bucket="$project-artifacts"
salt="$state/fixtures"

fixture_secrets() {
  mkdir -p "$salt/values"
  local key ca kind
  for key in pg owner saas_owner app saas relay customer wire writer api_lease relay_lease customer_lease platform_lease temporal minio artifact site redis model pii session ops revision personal cleanup; do
    openssl rand -hex 32 > "$salt/values/$key"
  done
  openssl rand -base64 32 > "$salt/values/kms"
  mkdir "$salt"/{issuer,minio,redis,temporal,client,customer,platform}
  : > "$state/cert.log"
  for ca in ca internode-ca reader-ca; do
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$project-$ca" \
      -keyout "$salt/$ca.key" -out "$salt/$ca.crt" >>"$state/cert.log" 2>&1
  done

  certify() {
    local dir=$1 cn=$2 san=$3 usage=$4 days=$5 ca=${6:-ca}
    openssl req -newkey rsa:2048 -nodes -subj "/CN=$cn" \
      -keyout "$dir/tls.key" -out "$state/cert.csr" >>"$state/cert.log" 2>&1
    printf 'subjectAltName=%s\nextendedKeyUsage=%s\n' "$san" "$usage" > "$state/cert.ext"
    openssl x509 -req -in "$state/cert.csr" -CA "$salt/$ca.crt" -CAkey "$salt/$ca.key" -CAcreateserial \
      -days "$days" -extfile "$state/cert.ext" -out "$dir/tls.crt" >>"$state/cert.log" 2>&1
    cp "$salt/$ca.crt" "$dir/ca.crt"
    chmod 600 "$dir/tls.key" "$dir/ca.crt"
  }
  local issuer_days=1
  [[ $scenario != expired ]] || issuer_days=0
  certify "$salt/issuer" identity DNS:identity serverAuth "$issuer_days"
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$salt/issuer/issuer.key" >>"$state/cert.log" 2>&1
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$salt/values/saas-jwt.pem" >>"$state/cert.log" 2>&1
  certify "$salt/minio" minio DNS:minio serverAuth 1
  mv "$salt/minio/tls.key" "$salt/minio/private.key"
  mv "$salt/minio/tls.crt" "$salt/minio/public.crt"
  certify "$salt/redis" redis DNS:redis serverAuth 1
  chmod 644 "$salt/redis/"{tls.key,ca.crt}
  certify "$salt/temporal" temporal DNS:temporal,DNS:reader serverAuth 1
  mv "$salt/temporal/tls.crt" "$salt/temporal/frontend.crt"
  mv "$salt/temporal/tls.key" "$salt/temporal/frontend.key"
  certify "$salt/temporal" temporal DNS:temporal serverAuth,clientAuth 1 internode-ca
  mv "$salt/temporal/tls.crt" "$salt/temporal/internode.crt"
  mv "$salt/temporal/tls.key" "$salt/temporal/internode.key"
  for kind in internode reader; do
    cp "$salt/$kind-ca.crt" "$salt/temporal/$kind-ca.crt"
  done
  cp "$salt/ca.crt" "$salt/temporal/frontend-ca.crt"
  cp "$salt/ca.crt" "$salt/temporal/jwks-ca-bundle.crt"
  # Native Temporal's trust-domain validation insists on directory and CA
  # ownership and modes independent of the hosted runner's umask.
  chmod 700 "$salt/temporal"
  chmod 644 "$salt/temporal/"*.crt
  chmod 600 "$salt/temporal/"*.key
  local subject
  for kind in client customer platform; do
    case "$kind" in
      client) subject=task4c-customer-client ;;
      customer) subject=task4c-customer-worker ;;
      platform) subject=task4c-backend-worker ;;
    esac
    certify "$salt/$kind" "$subject" "DNS:$subject" clientAuth 1
    sudo -n chown 10001:10001 "$salt/$kind/"{ca.crt,tls.key,tls.crt}
    chmod 755 "$salt/$kind"
    sudo -n chmod 600 "$salt/$kind/"{ca.crt,tls.key,tls.crt}
  done
}

secret() { cat "$salt/values/$1"; }

pg_sql() {
  local database=$1
  shift
  timeout 20s docker exec -i "$project-pg" psql -q -v ON_ERROR_STOP=1 -U postgres -d "$database" "$@"
}

db_url() {
  printf 'postgresql://%s:%s@pg:5432/%s' "$1" "$(secret "$2")" "$3"
}

migrate_schema() {
  run_container "$1" --network "$network" --dns 192.0.2.53 --cap-drop ALL \
    -u "$uid_gid" -e HOME=/tmp -w /workspace -e DATABASE_URL="$2" "${prisma_env[@]}" \
    -v "$saas:/workspace:ro" -v "$engine/packages/db/prisma:/engine-schema:ro" \
    -v "$state/prisma:/prisma:ro" "$node_image" apps/server/node_modules/prisma/build/index.js \
    migrate deploy --schema "$3"
}

migrate() {
  date +%s > "$state/startup"
  deadline=$((SECONDS+295))
  fixture_secrets
  for bridge in "$network" "$outside_network"; do
    docker network create --label "$label" --internal --ipv6=false \
      -o com.docker.network.bridge.gateway_mode_ipv4=isolated "$bridge" >/dev/null
  done
  docker volume create --label "$label" "$project-pg" >/dev/null
  start pg "$network" -v "$project-pg:/var/lib/postgresql/data" -e POSTGRES_PASSWORD="$(secret pg)" "$pg_image"
  await_ready pg docker exec "$project-pg" pg_isready -h 127.0.0.1 -U postgres
  pg_sql postgres >"$state/db-init.log" 2>&1 <<SQL
CREATE ROLE global LOGIN SUPERUSER PASSWORD '$(secret owner)';
CREATE ROLE gain_saas_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE ci_saas_owner LOGIN PASSWORD '$(secret saas_owner)';
CREATE ROLE temporal_platform LOGIN PASSWORD '$(secret temporal)';
CREATE DATABASE "$bdb" OWNER global;
CREATE DATABASE "$sdb" OWNER ci_saas_owner;
CREATE DATABASE temporal_platform OWNER temporal_platform;
CREATE DATABASE temporal_platform_visibility OWNER temporal_platform;
REVOKE CONNECT ON DATABASE "$bdb","$sdb",temporal_platform,temporal_platform_visibility FROM PUBLIC;
GRANT CONNECT ON DATABASE temporal_platform,temporal_platform_visibility TO temporal_platform;
SQL
  if [[ $scenario == migration ]]; then
    # The first migrations execute on this run's disposable DB, then deployment
    # must reject invalid SQL. This file is outside both fixed Git checkouts.
    mkdir -p "$saas/apps/server/prisma/migrations/29991231000000_ci_wrong_migration"
    echo 'SELECT missing_column FROM ci_missing_relation;' > "$saas/apps/server/prisma/migrations/29991231000000_ci_wrong_migration/migration.sql"
  fi
  migrate_schema migrate-saas "$(db_url ci_saas_owner saas_owner "$sdb")" \
    /workspace/apps/server/prisma/schema.prisma >"$state/migrate-saas.log" 2>&1
  record saas-migrations applied
  migrate_schema migrate-engine "$(db_url global owner "$bdb")" /engine-schema/schema.prisma >"$state/migrate-engine.log" 2>&1
  record engine-migrations applied
  pg_sql "$sdb" >"$state/saas-principals.log" 2>&1 <<SQL
ALTER ROLE gain_saas_app LOGIN PASSWORD '$(secret saas)';
GRANT CONNECT ON DATABASE "$sdb" TO gain_saas_app;
SQL
  pg_sql "$bdb" >"$state/engine-principals.log" 2>&1 <<SQL
ALTER ROLE app_user PASSWORD '$(secret app)';
CREATE ROLE ci_relay LOGIN PASSWORD '$(secret relay)' IN ROLE runtime_outbox_relay_worker;
CREATE ROLE ci_customer LOGIN PASSWORD '$(secret customer)' IN ROLE runtime_customer_worker_ops;
CREATE ROLE ci_wire LOGIN PASSWORD '$(secret wire)' IN ROLE app_user, runtime_worker;
CREATE ROLE ci_writer LOGIN PASSWORD '$(secret writer)' IN ROLE execution_budget_platform_writer;
CREATE ROLE ci_api_lease LOGIN PASSWORD '$(secret api_lease)' IN ROLE runtime_api;
CREATE ROLE ci_relay_lease LOGIN PASSWORD '$(secret relay_lease)' IN ROLE runtime_outbox_relay;
CREATE ROLE ci_customer_lease LOGIN PASSWORD '$(secret customer_lease)' IN ROLE runtime_worker;
CREATE ROLE ci_platform_lease LOGIN PASSWORD '$(secret platform_lease)' IN ROLE runtime_platform_worker;
GRANT CONNECT ON DATABASE "$bdb" TO app_user,ci_relay,ci_customer,ci_wire,ci_writer,ci_api_lease,ci_relay_lease,ci_customer_lease,ci_platform_lease;
SQL
  run_container seed-engine --network "$network" --dns 192.0.2.53 --entrypoint node \
    -e DATABASE_URL="$(db_url global owner "$bdb")" -v "$here/seed.cjs:/harness/seed.cjs:ro" \
    "$engine_image" /harness/seed.cjs >"$state/seed.log" 2>&1
  record platform-catalog seeded
  run_container temporal-schema --cap-drop ALL --network "$network" --dns 192.0.2.53 --entrypoint /bin/sh \
    -e TEMPORAL_PLATFORM_POSTGRES_HOST=pg -e TEMPORAL_PLATFORM_POSTGRES_PASSWORD="$(secret temporal)" \
    -v "$engine/infra/temporal-platform/schema-provision.sh:/schema.sh:ro" \
    "$temporal_admin" /schema.sh >"$state/temporal-schema.log" 2>&1
  record temporal-schema applied
}

probe() {
  timeout -k 1s 8s docker exec "$project-$1" node /harness/probe.mjs "${@:2}"
}

temporal_cli() {
  timeout -k 1s 8s docker exec "$project-temporal-admin" /bin/sh -eu -c '
    temporal "$@" --address temporal:7233 --tls --tls-ca-path /ca.crt --tls-server-name temporal \
      --api-key "$CI_TEMPORAL_ADMIN_TOKEN" --command-timeout 5s --output json
  ' -- "$@"
}

namespace_ready() {
  temporal_cli operator namespace describe --namespace "$1" >"$state/namespace-$1.json" 2>"$state/temporal-cli.log" &&
    run_namespace_contract "$1"
}

run_namespace_contract() {
  timeout -k 1s 8s docker run --rm --name "$project-contract-$1" --label "$label" \
    --security-opt no-new-privileges -i --network none --cap-drop ALL -u "$uid_gid" \
    -v "$engine:/engine:ro" "$node_image" node /engine/infra/temporal-platform/namespace-contract.mjs \
    "$1" < "$state/namespace-$1.json" > "$state/namespace-contract-$1.log" 2>&1
}

poller() {
  timeout -k 1s 8s docker exec -e FIXTURE_TEMPORAL_ADMIN="$temporal_admin_token" \
    "$project-engine-api" node /harness/temporal-poll.cjs "$1" "$2"
}

start_temporal() {
  temporal_admin_token=$(run_container sign-admin --network none -u "$uid_gid" \
    -v "$here:/harness:ro" -v "$salt/issuer:/secrets:ro" "$node_image" /harness/fixture.mjs admin)
  local -a temporal_options=(
    # The runner UID can be absent from the native image's passwd database.
    --user "$uid_gid" -e USER=ci-temporal -e HOME=/tmp
    -e BIND_ON_IP=0.0.0.0 -e TEMPORAL_BROADCAST_ADDRESS=127.0.0.1 \
    -e TEMPORAL_PLATFORM_POSTGRES_HOST=pg -e TEMPORAL_PLATFORM_POSTGRES_PASSWORD="$(secret temporal)" \
    -e TEMPORAL_PLATFORM_TLS_SERVER_NAME=temporal -e TEMPORAL_PLATFORM_READER_SERVER_NAME=reader \
    -e TEMPORAL_PLATFORM_JWKS_URI="$issuer/issuer/jwks.json" -e TEMPORAL_PLATFORM_JWT_AUDIENCE=global-backend:platform-temporal-test \
    -e TEMPORAL_PLATFORM_READER_SUBJECT=task4c-growthos-reader -e TEMPORAL_RUNTIME_JWT_ISSUER=https://growthos.example/temporal-runtime \
    -e TEMPORAL_PLATFORM_WORKER_SUBJECT=task4c-backend-worker -e TEMPORAL_CUSTOMER_WORKER_SUBJECT=task4c-customer-worker \
    -e TEMPORAL_CUSTOMER_CLIENT_SUBJECT=task4c-customer-client -e TEMPORAL_PROVISION_ADMIN_SUBJECT=task4c-provision-admin \
    -e TEMPORAL_SCHEDULE_WRITER_SUBJECT=task4c-backend-schedule-writer \
    -e TEMPORAL_SERVER_CONFIG_FILE_PATH=/etc/temporal-platform/temporal.yaml -e TEMPORAL_ALLOW_NO_AUTH=false \
    -e TEMPORAL_SERVICES=frontend,internal-frontend,history,matching,worker \
    -e SSL_CERT_FILE=/run/secrets/temporal-platform/jwks-ca-bundle.crt \
    -v "$engine/infra/temporal-platform/config:/etc/temporal-platform:ro" \
    -v "$salt/temporal:/run/secrets/temporal-platform:ro"
  )
  start temporal "$network" --entrypoint /usr/local/bin/temporal-server "${temporal_options[@]}" "$temporal_image" start
  start temporal-admin "$network" --entrypoint /bin/sh -e CI_TEMPORAL_ADMIN_TOKEN="$temporal_admin_token" \
    -v "$salt/ca.crt:/ca.crt:ro" "$temporal_admin" -c 'exec sleep 330'
  await_local temporal-cluster temporal_cli operator cluster health
  for namespace in default platform-automation; do
    if ! temporal_cli operator namespace describe --namespace "$namespace" >/dev/null 2>"$state/temporal-cli.log"; then
      local -a flags=()
      grep -Eiq 'namespace.*not found|not found.*namespace' "$state/temporal-cli.log"
      if [[ $namespace == platform-automation ]]; then
        flags=(--data platform_non_tenant=true --data platform_contract=1 \
          --description 'Dedicated non-tenant platform automation workflows')
      fi
      temporal_cli operator namespace create --namespace "$namespace" --retention 7d "${flags[@]}" >/dev/null
    fi
    await_local "temporal-$namespace" namespace_ready "$namespace"
  done
  temporal_proof="sha256:$(cat "$state/namespace-default.json" "$state/namespace-platform-automation.json" "$salt/ca.crt" | sha256sum | cut -d' ' -f1)"
}

start_storage() {
  mkdir "$state/minio-data"
  start minio "$network" -u "$uid_gid" -v "$state/minio-data:/data" \
    -e MINIO_ROOT_USER=ci-minio -e MINIO_ROOT_PASSWORD="$(secret minio)" \
    -e MINIO_KMS_SECRET_KEY="ci-kms:$(secret kms)" -v "$salt/minio:/certs:ro" \
    "$minio_image" server --certs-dir /certs /data
  await_local minio-https probe identity http https://minio:9000/minio/health/ready
  run_container buckets --network "$network" --dns 192.0.2.53 --entrypoint /bin/sh \
    -e MINIO_ENDPOINT=https://minio:9000 -e MINIO_ROOT_USER=ci-minio -e MINIO_ROOT_PASSWORD="$(secret minio)" \
    -e S3_BUCKET="$site_bucket" -e SELLER_DOCUMENTS_S3_BUCKET="$project-seller" \
    -e GENERIC_OPERATION_ARTIFACT_S3_BUCKET="$artifact_bucket" \
    -e GENERIC_OPERATION_ARTIFACT_S3_ACCESS_KEY=ci-artifact -e GENERIC_OPERATION_ARTIFACT_S3_SECRET_KEY="$(secret artifact)" \
    -e GENERIC_OPERATION_ARTIFACT_PERSONAL_READ_ACCESS_KEY=ci-personal -e GENERIC_OPERATION_ARTIFACT_PERSONAL_READ_SECRET_KEY="$(secret personal)" \
    -e GENERIC_OPERATION_ARTIFACT_CLEANUP_S3_ACCESS_KEY=ci-cleanup -e GENERIC_OPERATION_ARTIFACT_CLEANUP_S3_SECRET_KEY="$(secret cleanup)" \
    -e SITE_STORAGE_SECRET="$(secret site)" -v "$salt/ca.crt:/ca.crt:ro" \
    -v "$engine/infra/minio:/config:ro" -v "$state/mc:/usr/local/bin/mc:ro" "$node_image" -eu -c '
      mkdir -p /root/.mc/certs/CAs
      cp /ca.crt /root/.mc/certs/CAs/ci.crt
      /bin/sh /config/bootstrap.sh
      printf "%s" "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"s3:GetLifecycleConfiguration\",\"s3:ListBucket\"],\"Resource\":[\"arn:aws:s3:::$S3_BUCKET\"]},{\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\",\"s3:PutObject\",\"s3:DeleteObject\",\"s3:PutObjectTagging\"],\"Resource\":[\"arn:aws:s3:::$S3_BUCKET/*\"]}]}" > /tmp/site.json
      mc admin policy create deployment ci-site /tmp/site.json
      mc admin user add deployment ci-site "$SITE_STORAGE_SECRET"
      mc admin policy attach deployment ci-site --user ci-site
    ' >"$state/buckets.log" 2>&1
  record storage lifecycle_provisioned
}

verify_site_grant() {
  local workspace grant
  workspace=$(cat /proc/sys/kernel/random/uuid)
  grant=$(timeout 8s docker exec -e FIXTURE_WORKSPACE="$workspace" "$project-identity" node /harness/fixture.mjs grant)
  timeout -k 1s 12s docker run --rm --name "$project-site-grant" --label "$label" \
    --network "$network" --dns 192.0.2.53 --security-opt no-new-privileges --entrypoint node \
    -v "$here:/harness:ro" -v "$salt/ca.crt:/ca.crt:ro" -e NODE_EXTRA_CA_CERTS=/ca.crt \
    -e SITE_BUILD_BUDGET_GRANT_JWKS_URI="$issuer/issuer/jwks.json" -e SITE_BUILD_BUDGET_GRANT_ISSUER="$issuer" \
    -e SITE_BUILD_BUDGET_GRANT_AUDIENCE=global-backend:site-builder-budget -e SITE_BUILD_BUDGET_GRANT_ALGORITHMS=RS256 \
    -e FIXTURE_WORKSPACE="$workspace" -e FIXTURE_GRANT="$grant" "$engine_image" \
    /harness/grant.cjs >"$state/grant.log" 2>&1
  record site-grant verified_and_wrong_binding_rejected
}

redis_ping() {
  [[ $(timeout -k 1s 5s docker exec -e REDISCLI_AUTH="$(secret redis)" "$project-redis" \
    redis-cli --tls --cacert /tls/ca.crt --sni redis -h redis -p 6379 PING 2>"$state/redis-probe.log") == PONG ]]
}

start_saas_application() {
  local name=$1 entry=$2
  shift 2
  local saas_url consumer_enabled=true
  if [[ $name == candidate-web ]]; then consumer_enabled=false; fi
  saas_url=$(db_url gain_saas_app saas "$sdb")
  local -a s=(
    -u "$uid_gid" -w /workspace -v "$state/prisma:/prisma:ro"
    -v "$here:/harness:ro" -v "$salt/ca.crt:/ca.crt:ro" -e NODE_EXTRA_CA_CERTS=/ca.crt
    -e PRISMA_QUERY_ENGINE_LIBRARY=/prisma/libquery_engine.so.node
    -e NODE_ENV=production -e HOST=0.0.0.0 -e PORT=4020 -e SPA_DIST_DIR=apps/web/dist
    -e DATABASE_URL="$saas_url" -e APP_DATABASE_URL="$saas_url"
    -e ENGINE_ORIGIN=http://engine-api:3000 -e ENGINE_JWT_PRIVATE_KEY="$(secret saas-jwt.pem)"
    -e ENGINE_JWT_KEY_ID=ci-saas -e ENGINE_JWT_ISSUER="$issuer"
    -e SESSION_SECRET="$(secret session)" -e OPS_SESSION_SECRET="$(secret ops)"
    -e PLATFORM_AUTHORITY_MODE=internal_db -e LEGACY_EXECUTION_BUDGET_MODE=bypass
    -e EVENT_CONSUMER_ENABLED="$consumer_enabled" -e EVENT_CONSUMER_INTERVAL_MS=3000 -e OUTREACH_SEND_ENABLED=false
  )
  if [[ $scenario == recovery ]]; then
    s+=(-e WALLET_BILLING_ENABLED=true -v "$here/../recovery:/recovery:ro")
  else
    s+=(-v "$saas:/workspace:ro")
  fi
  start "$name" "$network" "${s[@]}" "$@" "${saas_image:-$node_image}" "apps/server/dist/$entry.js"
}

start_apps() {
  local engine_ip
  engine_ip=$(docker network inspect "$network" | jq -er '.[0].IPAM.Config[0].Subnet' |
    python3 -c 'import ipaddress,sys; print(ipaddress.ip_network(sys.stdin.readline().strip())[-3])')
  local -a b=(
    -v "$here:/harness:ro" -v "$salt/ca.crt:/ca.crt:ro" -e NODE_EXTRA_CA_CERTS=/ca.crt
    -e APP_ENVIRONMENT=production -e APP_DATABASE_URL="$(db_url app_user app "$bdb")"
    -e RUNTIME_IMAGE_REFERENCE="$engine_reference" -e API_BIND_HOST="$engine_ip"
    -e AUTH_JWKS_URI="$issuer/.well-known/jwks.json" -e AUTH_ISSUER="$issuer" -e AUTH_AUDIENCE=global-backend
    -e AUTH_WORKSPACE_CLAIM=workspace
    -e 'AUTH_ROLE_SCOPE_MAP_JSON={"saas-admin":["acquisition:read"],"saas-member":["acquisition:read"],"saas-event-consumer":["acquisition:read","personal-data:read","acquisition:event:ack"]}'
    -e PII_KEYRING_JSON="{\"activeKeyId\":\"ci\",\"keys\":{\"ci\":\"$(secret pii)\"}}"
    -e OUTREACH_DNC_HMAC_PEPPER="$(secret pii)" -e DATA_PROCESSOR_JURISDICTION=US
    -e PLATFORM_AUTHORITY_MODE=internal_db -e LEGACY_EXECUTION_BUDGET_MODE=bypass
    -e TEMPORAL_CLUSTER_ID="$project" -e TEMPORAL_CLUSTER_PROOF_DIGEST="$temporal_proof"
    -e TEMPORAL_CUSTOMER_BACKEND_MODE=postgres_platform -e TEMPORAL_ADDRESS=temporal:7233
    -e TEMPORAL_NAMESPACE=default -e TEMPORAL_TLS_SERVER_NAME=temporal -e TEMPORAL_TLS_CA_FILE=/machine/ca.crt
    -e MACHINE_BOOTSTRAP_ENDPOINT="$issuer/api/internal/v1/platform-machine-tokens"
    -e MACHINE_BOOTSTRAP_CA_FILE=/machine/ca.crt -e MACHINE_BOOTSTRAP_CERT_FILE=/machine/tls.crt -e MACHINE_BOOTSTRAP_KEY_FILE=/machine/tls.key
    -e MACHINE_BOOTSTRAP_CONFIGURATION_REVISION="$(secret revision)"
    -e TEMPORAL_MACHINE_JWKS_URI="$issuer/issuer/jwks.json"
    -e TEMPORAL_MACHINE_ISSUER=https://growthos.example/temporal-runtime -e TEMPORAL_MACHINE_AUDIENCE=global-backend:platform-temporal-test
  )
  local -a customer_deps=(
    -e MODEL_GATEWAY_URL="$issuer/v1" -e MODEL_GATEWAY_KEY="$(secret model)" -e MODEL_TIMEOUT_MS=3000
    -e MODEL_ACQUISITION_REASONING_MODEL=deepseek-v4-pro
    -e REDIS_URL="rediss://:$(secret redis)@redis:6379"
    -e S3_ENDPOINT=https://minio:9000 -e S3_BUCKET="$site_bucket" -e S3_REGION=us-east-1
    -e S3_ACCESS_KEY=ci-site -e S3_SECRET_KEY="$(secret site)"
    -e GENERIC_OPERATION_ARTIFACT_S3_ENDPOINT=https://minio:9000 -e GENERIC_OPERATION_ARTIFACT_S3_BUCKET="$artifact_bucket"
    -e GENERIC_OPERATION_ARTIFACT_S3_REGION=us-east-1 -e GENERIC_OPERATION_ARTIFACT_S3_ACCESS_KEY=ci-artifact
    -e GENERIC_OPERATION_ARTIFACT_S3_SECRET_KEY="$(secret artifact)" -e GENERIC_OPERATION_ARTIFACT_S3_FORCE_PATH_STYLE=true
    -e SITE_BUILD_BUDGET_GRANT_JWKS_URI="$issuer/issuer/jwks.json"
    -e SITE_BUILD_BUDGET_GRANT_ISSUER="$issuer" -e SITE_BUILD_BUDGET_GRANT_AUDIENCE=global-backend:site-builder-budget
    -e SITE_BUILD_BUDGET_GRANT_ALGORITHMS=RS256
  )
  start_saas_application saas-api main
  start_saas_application saas-worker worker
  start engine-api "$network" --ip "$engine_ip" "${b[@]}" "${customer_deps[@]}" \
    -v "$salt/client:/machine:ro" -e TEMPORAL_MACHINE_SUBJECT=task4c-customer-client \
    -e OUTBOX_RELAY_DATABASE_URL="$(db_url ci_relay relay "$bdb")" \
    -e RUNTIME_API_LEASE_DATABASE_URL="$(db_url ci_api_lease api_lease "$bdb")" \
    -e RUNTIME_OUTBOX_RELAY_LEASE_DATABASE_URL="$(db_url ci_relay_lease relay_lease "$bdb")" "$engine_image" api
  start engine-customer "$network" "${b[@]}" "${customer_deps[@]}" \
    -v "$salt/customer:/machine:ro" -e TEMPORAL_MACHINE_SUBJECT=task4c-customer-worker \
    -e CUSTOMER_WORKER_OPS_DATABASE_URL="$(db_url ci_customer customer "$bdb")" \
    -e GENERIC_OPERATION_ARTIFACT_CLEANUP_S3_ACCESS_KEY=ci-cleanup \
    -e GENERIC_OPERATION_ARTIFACT_CLEANUP_S3_SECRET_KEY="$(secret cleanup)" \
    -e SITE_BUILD_PROVIDER_WIRE_DATABASE_URL="$(db_url ci_wire wire "$bdb")" \
    -e RUNTIME_WORKER_LEASE_DATABASE_URL="$(db_url ci_customer_lease customer_lease "$bdb")" "$engine_image" customer-worker
  start engine-platform "$network" "${b[@]}" \
    -v "$salt/platform:/machine:ro" -e TEMPORAL_MACHINE_SUBJECT=task4c-backend-worker \
    -e EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL="$(db_url ci_writer writer "$bdb")" \
    -e RUNTIME_PLATFORM_WORKER_LEASE_DATABASE_URL="$(db_url ci_platform_lease platform_lease "$bdb")" "$engine_image" platform-worker
}

engine_health() {
  probe identity engine "$engine_ready_url" > "$state/engine-health.json"
  local rc=$?
  if [[ -s "$state/engine-health.json" ]]; then
    cp "$state/engine-health.json" "$evidence/engine-health.json"
  fi
  return "$rc"
}

run() {
  local elapsed=$(( $(date +%s) - $(cat "$state/startup") ))
  deadline=$((SECONDS+295-elapsed))
  local -a harness_mount=(-v "$here:/harness:ro" -v "$salt/ca.crt:/ca.crt:ro" -e NODE_EXTRA_CA_CERTS=/ca.crt)
  start identity "$network" -u "$uid_gid" "${harness_mount[@]}" -e FIXTURE_PASSWORD="$(secret session)" \
    -v "$salt/issuer:/secrets:ro" -e FIXTURE_REVISION="$(secret revision)" \
    -e FIXTURE_MODEL_CREDENTIAL="$(secret model)" "$node_image" /harness/fixture.mjs
  if [[ $scenario == expired ]]; then
    await_local expired-certificate-rejected probe identity expired "$issuer/fixture"
    return 1
  fi
  await_local identity-https probe identity http "$issuer/fixture" gain-ci-fixture

  start redis "$network" -v "$salt/redis:/tls:ro" "$redis_image" redis-server \
    --port 0 --tls-port 6379 --tls-cert-file /tls/tls.crt --tls-key-file /tls/tls.key \
    --tls-ca-cert-file /tls/ca.crt --tls-auth-clients no --requirepass "$(secret redis)"
  start smtp "$network" "$smtp_image"
  local outside_bridge=$outside_network
  if [[ $scenario == outside ]]; then outside_bridge=$network; fi
  start outside "$outside_bridge" "${harness_mount[@]}" "$node_image" \
    -e 'require("node:http").createServer((req,res)=>res.end("outside")).listen(8080,"0.0.0.0")'
  await_local outside-positive-control probe outside http http://127.0.0.1:8080 outside
  local outside_ip
  outside_ip=$(docker inspect "$project-outside" | jq -er --arg network "$outside_bridge" '.[0].NetworkSettings.Networks[$network].IPAddress')
  if [[ $scenario == receiver ]]; then docker rm -f "$project-smtp" >/dev/null; fi
  if [[ $scenario == cleanup ]]; then record deliberate-failure resources_created; return 1; fi
  if ! probe identity network "$outside_ip" > "$evidence/network-control.json"; then
    case "$scenario" in
      outside) jq -e '.outside and .smtp and .fixed and (.defaultRoute | not)' "$evidence/network-control.json" >/dev/null ;;
      receiver) jq -e '.fixed and (.smtp | not) and (.outside | not) and (.defaultRoute | not)' "$evidence/network-control.json" >/dev/null ;;
      *) return 1 ;;
    esac
    record network-control "${scenario}_rejected"
    return 1
  fi
  if [[ $scenario == outside || $scenario == receiver ]]; then
    record network-control missing_expected_rejection
    return 1
  fi
  record network-control isolated
  local engine_ready_url=http://engine-api:3000/api/v1/health/ready
  if [[ $scenario == fake-ready ]]; then
    engine_ready_url="$issuer/observe/fake-ready"
    if engine_health; then return 1; fi
    jq -e '.http == 200 and .ready == false' "$evidence/engine-health.json" >/dev/null
    record fake-green rejected
    return 1
  fi
  await_local redis-tls redis_ping
  start_storage
  verify_site_grant
  start_temporal
  start_apps
  local service
  for service in saas-api saas-worker engine-api engine-customer engine-platform; do
    probe "$service" network "$outside_ip" > "$evidence/network-$service.json"
    record "$service-egress" isolated_with_local_control
  done

  await_local saas-db-engine probe saas-api saas http://127.0.0.1:4020/health/ready
  await_local web-static probe identity web "$issuer/auth/login"
  await_local engine-aggregate engine_health
  await_local customer-poll poller default task4c-customer-worker
  await_local platform-poll poller platform-automation task4c-backend-worker
  verify_scenario
  record scenario-admission diagnostic_ready
}

verify_scenario() {
  local workspace event
  workspace=$(probe identity session)
  [[ $workspace =~ ^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$ ]]
  record saas-session signed_cookie_readback
  if [[ $scenario == recovery ]]; then printf '%s\n' "$workspace" > "$state/recovery-workspace"; fi

  event=$(cat /proc/sys/kernel/random/uuid)
  pg_sql "$bdb" >"$state/event-seed.log" 2>&1 <<SQL
BEGIN;
INSERT INTO workspace (id, name, updated_at) VALUES ('$workspace', 'CI Synthetic Workspace', now());
INSERT INTO outbox_event (event_id, workspace_id, event_type, aggregate_type, aggregate_id, payload)
VALUES ('$event', '$workspace', 'DeletionCompleted', 'DeletionRequest', '$event',
  jsonb_build_object('snapshot_version', 1, 'deletion_request_id', '$event',
    'subject_type', 'contact', 'subject_ref', '$event', 'contacts_erased', 0,
    'contact_points_erased', 0, 'field_evidence_erased', 0, 'signals_revoked', 0,
    'companies_suppressed', 0, 'leads_rescore_requested', 0, 'rule_version', 'ci',
    'erased_at', now()));
COMMIT;
SQL
  event_applied() {
    local backend saas_counts
    backend=$(pg_sql "$bdb" -At <<SQL
SELECT json_build_object(
  'published', (SELECT count(*) FROM outbox_event WHERE event_id='$event' AND workspace_id='$workspace' AND published_at IS NOT NULL),
  'delivery', count(*),
  'acknowledged', count(*) FILTER (WHERE status='ACKED' AND acked_at IS NOT NULL)
) FROM outbox_delivery WHERE event_id='$event' AND workspace_id='$workspace' AND sink='saas';
SQL
) || return 1
    saas_counts=$(pg_sql "$sdb" -At <<SQL
SELECT json_build_object(
  'inbox', count(*),
  'applied', count(*) FILTER (WHERE projection_status='APPLIED'),
  'acknowledged', count(*) FILTER (WHERE acked_at IS NOT NULL),
  'quarantined', count(*) FILTER (WHERE projection_status='QUARANTINED')
) FROM event_inbox WHERE event_id='$event' AND workspace_id='$workspace';
SQL
) || return 1
    jq -n --argjson backend "$backend" --argjson saas "$saas_counts" \
      '{backend:$backend,saas:$saas}' > "$evidence/event-delivery.json"
    jq -e '.backend.published == 1 and .backend.delivery == 1 and .backend.acknowledged == 1 and
      .saas.inbox == 1 and .saas.applied == 1 and .saas.acknowledged == 1 and .saas.quarantined == 0' \
      "$evidence/event-delivery.json" >/dev/null
  }
  await_local relay-inbox-ack event_applied
  record relay-event acked_once_and_applied
}

# Drivers are orchestration code from the workflow checkout. They share the
# disposable stack helpers and run candidate workloads only inside that stack.
run_scenario_drivers() {
  local phase_filter=$1 drivers driver path failed=0 rc
  drivers=$(jq -r --arg phase "$phase_filter" \
    '[.[] | select(.state == "runnable" and ((.phase // "scenarios") == $phase)) | .driver] | unique[]' \
    "$here/scenarios.json")
  [[ -n $drivers ]] || return 0
  while IFS= read -r driver; do
    [[ $driver =~ ^[a-z0-9-]+[.]sh$ ]]
    path="$here/scenarios/$driver"
    [[ -f $path && ! -L $path ]]
    record "scenario-$driver" started
    rc=0
    (source "$path") || rc=$?
    record "scenario-$driver" "$([[ $rc == 0 ]] && echo pass || echo failed)"
    if (( rc != 0 )); then failed=1; fi
  done <<< "$drivers"
  return "$failed"
}

scenarios() {
  run_scenario_drivers scenarios
}

business_scenarios() {
  run_scenario_drivers business-scenarios
}
