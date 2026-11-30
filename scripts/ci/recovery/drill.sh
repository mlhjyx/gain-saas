# shellcheck shell=bash
# Loaded by the hosted-only 6a launcher after its run/attempt guard.
recovery_dir="$here/../recovery"
saas_image="$project-n:bundle"
next_image="$project-next:bundle"
next_source="$state/saas-next"
migration=20261130235900_ci_recovery_expand

recovery_prepare() {
  local checkout=${RECOVERY_CHECKOUT:?} next=${RECOVERY_NEXT_SHA:?}
  [[ $next =~ ^[0-9a-f]{40}$ ]]
  [[ $(git -C "$checkout" rev-parse HEAD) == "$next" ]]
  local parent
  parent=$(git -C "$checkout" cat-file -p HEAD | awk '$1 == "parent" {print $2; exit}')
  [[ $parent == "$SAAS_SHA" ]]
  prepare
  mkdir "$next_source"
  git -C "$checkout" archive "$next" | tar -x -C "$next_source"
  # The two frozen inputs have the same lock. Use the 6a verified offline store.
  cmp "$saas/pnpm-lock.yaml" "$next_source/pnpm-lock.yaml"
  mkdir "$next_source/apps/server/prisma/migrations/$migration"
  cp "$recovery_dir/additive.sql" "$next_source/apps/server/prisma/migrations/$migration/migration.sql"
  record recovery-revisions verified
}

pack_version() {
  local image=$1 version=$2 checkout=$3 source=$4
  local sha tree digest pack="$project-pack-$version"
  sha=$(git -C "$checkout" rev-parse HEAD)
  tree=$(git -C "$checkout" rev-parse HEAD^{tree})
  # Copy the built workspace into a stopped, networkless container. Its image
  # digest covers server, worker, SPA, dependencies and migration files.
  docker create --name "$pack" --label "$label" --network none -w /workspace "$node_image" node --version >/dev/null
  (cd "$source" && tar -cf - .) | docker cp - "$pack:/workspace/"
  docker commit --change "LABEL $label" --change "LABEL org.opencontainers.image.revision=$sha" \
    "$pack" "$image" >/dev/null
  docker rm -v "$pack" >/dev/null
  digest=$(docker image inspect --format '{{.Id}}' "$image")
  jq -n --arg sha "$sha" --arg tree "$tree" --arg digest "$digest" --arg base "$node_image" \
    --arg lock "$(sha256sum "$source/pnpm-lock.yaml" | cut -d' ' -f1)" \
    --arg spa "$(sha256sum "$source/apps/web/dist/index.html" | cut -d' ' -f1)" \
    '{sourceSha:$sha,sourceTree:$tree,imageId:$digest,nodeBase:$base,pnpmLockSha256:$lock,spaIndexSha256:$spa}' \
    > "$evidence/version-$version.json"
  record "bundle-$version" created
}

recovery_build() {
  build
  pack_version "$saas_image" n "$SAAS_CHECKOUT" "$saas"
  local saas="$next_source"
  build
  printf '\n<!-- ci-recovery additive candidate -->\n' >> "$saas/apps/web/dist/index.html"
  pack_version "$next_image" next "$RECOVERY_CHECKOUT" "$saas"
  jq -n --slurpfile n "$evidence/version-n.json" --slurpfile next "$evidence/version-next.json" \
    --arg migration "$migration" --arg sql "$(sha256sum "$recovery_dir/additive.sql" | cut -d' ' -f1)" \
    '{n:$n[0],next:($next[0] + {overlays:{migration:$migration,migrationSha256:$sql,spaMarker:"ci-recovery additive candidate"}})}' \
    > "$evidence/versions.json"
  jq -e '.n.imageId != .next.imageId and .n.spaIndexSha256 != .next.spaIndexSha256' "$evidence/versions.json" >/dev/null
}

fixture_probe() {
  timeout -k 1s 8s docker exec -i "$project-identity" node --input-type=module - "$@" < "$recovery_dir/probe.mjs"
}

wallet_fixture() {
  local database=$1 mode=$2
  local url
  url=$(db_url gain_saas_app saas "$database")
  timeout -k 2s 30s docker run --rm --name "$project-wallet-$mode" --label "$label" --network "$network" \
    --dns 192.0.2.53 --cap-drop ALL --security-opt no-new-privileges -u "$uid_gid" \
    -e APP_DATABASE_URL="$url" -e PRISMA_QUERY_ENGINE_LIBRARY=/prisma/libquery_engine.so.node \
    -v "$state/prisma:/prisma:ro" -v "$recovery_dir:/recovery:ro" \
    "$saas_image" node /recovery/wallet-fixture.cjs "$mode" "$workspace" "$task_run"
}

enqueue_deletion() {
  local id=$1
  pg_sql "$bdb" <<SQL
INSERT INTO outbox_event (event_id, workspace_id, event_type, aggregate_type, aggregate_id, payload)
VALUES ('$id', '$workspace', 'DeletionCompleted', 'DeletionRequest', '$id',
  jsonb_build_object('snapshot_version', 1, 'deletion_request_id', '$id',
    'subject_type', 'contact', 'subject_ref', '$id', 'contacts_erased', 0,
    'contact_points_erased', 0, 'field_evidence_erased', 0, 'signals_revoked', 0,
    'companies_suppressed', 0, 'leads_rescore_requested', 0, 'rule_version', 'ci', 'erased_at', now()));
SQL
}

seed_pending() {
  local task
  task=$(cat /proc/sys/kernel/random/uuid)
  pg_sql "$sdb" <<SQL
BEGIN;
INSERT INTO acquisition_task (id, workspace_id, name, created_by, updated_at)
VALUES ('$task', '$workspace', 'CI recovery task', '$task', now());
INSERT INTO task_run (id, workspace_id, task_id, engine_run_id, requested_by, status)
VALUES ('$task_run', '$workspace', '$task', '$engine_run', '$task', 'RUNNING');
INSERT INTO billing_price_card (id, action_code, display_name, pricing_mode, credits_per_unit, updated_at)
VALUES (gen_random_uuid(), 'ci_recovery', 'CI recovery credit', 'PER_UNIT_OUTCOME', 2, now());
COMMIT;
SQL
  wallet_fixture "$sdb" seed
  # Stop the old worker before publishing the two durable inputs.
  timeout -k 1s 12s docker rm -f "$project-saas-worker" >/dev/null
  enqueue_deletion "$deletion"
  pg_sql "$bdb" <<SQL
INSERT INTO outbox_event (event_id, workspace_id, event_type, aggregate_type, aggregate_id, payload)
VALUES ('$completion', '$workspace', 'DiscoveryRunCompleted', 'DiscoveryRun', '$engine_run',
  jsonb_build_object('status', 'DONE', 'stats', jsonb_build_object('quickScan', jsonb_build_object('leads', 3))));
SQL
}

snapshot() {
  local database=$1 file=$2 backend saas_state smtp
  backend=$(pg_sql "$bdb" -At -v workspace="$workspace" -v first="$deletion" -v second="$completion" \
    < "$recovery_dir/backend-snapshot.sql") || return 1
  saas_state=$(pg_sql "$database" -At -v workspace="$workspace" -v task_run="$task_run" -v deletion="$deletion" \
    -v completion="$completion" -v engine_run="$engine_run" < "$recovery_dir/snapshot.sql") || return 1
  smtp=$(fixture_probe smtp) || return 1
  jq -n --argjson backend "$backend" --argjson data "$saas_state" --argjson smtp "$smtp" '
    $data | .outreach.smtp = $smtp | .events |= [range(0;2) as $i | .[$i] + $backend[$i]]
  ' > "$file"
}

mark_time() {
  jq -cn --arg stage "$1" --arg time "$(date -u +%FT%T.%3NZ)" \
    --argjson monotonicMs "$(awk '{printf "%.0f", $1*1000}' /proc/uptime)" \
    '{stage:$stage,at:$time,monotonicMs:$monotonicMs}' >> "$evidence/timeline.jsonl"
}

pending_observed() {
  snapshot "$sdb" "$evidence/before.json" &&
    node "$recovery_dir/check.mjs" pending "$evidence/before.json" >/dev/null
}

candidate_adoption() {
  local spa=$1 expected=$2 web_ok=false worker_ok=false worker_running worker_exit web_digest worker_digest
  if fixture_probe web candidate-web "$spa"; then web_ok=true; fi
  web_digest=$(docker inspect --format '{{.Image}}' "$project-candidate-web")
  worker_digest=$(docker inspect --format '{{.Image}}' "$project-candidate-worker")
  worker_running=$(docker inspect --format '{{.State.Running}}' "$project-candidate-worker")
  if [[ $worker_running == true ]] &&
    timeout 8s docker logs --tail 150 "$project-candidate-worker" 2>&1 |
      grep -F '事件消费 worker 已启动(enabled=true,' >/dev/null; then
    worker_ok=true
  fi
  worker_exit=$(docker inspect --format '{{.State.ExitCode}}' "$project-candidate-worker")
  jq -n --argjson webReady "$web_ok" --argjson workerReady "$worker_ok" --argjson workerExit "$worker_exit" \
    --arg expectedDigest "$expected" --arg webDigest "$web_digest" --arg workerDigest "$worker_digest" \
    '{ $webReady, $workerReady, $workerExit, $expectedDigest, $webDigest, $workerDigest }' > "$evidence/candidate-observed.json"
  local rc=0
  node "$recovery_dir/check.mjs" adoption "$evidence/candidate-observed.json" > "$evidence/candidate-adoption.json" || rc=$?
  [[ $rc == 1 && $web_ok == true && $worker_running == false && $worker_exit -ne 0 ]]
  timeout 8s docker logs --tail 150 "$project-candidate-worker" 2>&1 |
    grep -F '配置无效 —— PROCESS_ROLE:' >/dev/null
  jq -e '.eligible == false and .reasons == ["worker_not_ready"]' "$evidence/candidate-adoption.json" >/dev/null
}

compatibility_gate() {
  local database=$1 evidence_file=$2 rc=0
  wallet_fixture "$database" compatibility > "$state/schema-probe.log" 2>&1 || rc=$?
  local verdict=error
  if [[ $rc == 0 ]]; then verdict=compatible
  elif [[ $rc == 42 && $(cat "$state/schema-probe.log") == P2022 ]]; then verdict=incompatible
  fi
  jq -n --arg verdict "$verdict" --argjson clientExit "$rc" '{ $verdict, $clientExit }' > "$evidence/$evidence_file"
  [[ $verdict == compatible ]]
}

worker_exited() {
  [[ $(timeout 4s docker inspect --format '{{.State.Status}}' "$project-candidate-worker") == exited ]]
}

restored() {
  local spa=$1 digest=$2
  [[ $(docker inspect --format '{{.Image}} {{.State.Running}}' "$project-saas-api") == "$digest true" &&
     $(docker inspect --format '{{.Image}} {{.State.Running}}' "$project-saas-worker") == "$digest true" ]] &&
    fixture_probe web saas-api "$spa" &&
    [[ $(pg_sql "$sdb" -Atc "SELECT count(*) FROM event_inbox WHERE event_id='$sentinel' AND workspace_id='$workspace'
      AND projection_status='APPLIED' AND acked_at IS NOT NULL") == 1 ]] &&
    [[ $(pg_sql "$bdb" -Atc "SELECT count(*) FROM outbox_delivery WHERE event_id='$sentinel' AND workspace_id='$workspace'
      AND sink='saas' AND status='ACKED' AND acked_at IS NOT NULL") == 1 ]]
}

reconciled() {
  snapshot "$sdb" "$evidence/after.json" &&
    node "$recovery_dir/check.mjs" compare "$evidence/before.json" "$evidence/after.json" > "$evidence/reconciliation.json"
}

negative_controls() {
  local clone="${sdb}_broken"
  # Disconnect the run's SaaS clients before taking an actual database copy.
  timeout -k 1s 12s docker rm -f "$project-saas-worker" "$project-saas-api" >/dev/null
  pg_sql postgres -c "CREATE DATABASE \"$clone\" WITH TEMPLATE \"$sdb\" OWNER ci_saas_owner"
  pg_sql postgres -c "REVOKE CONNECT ON DATABASE \"$clone\" FROM PUBLIC; GRANT CONNECT ON DATABASE \"$clone\" TO gain_saas_app"
  # Use the same rollback gate against an actual incompatible schema copy.
  pg_sql "$clone" <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE public.wallet_hold RENAME COLUMN held_credits TO incompatible_held_credits;
COMMIT;
SQL
  if compatibility_gate "$clone" incompatible-schema.json; then return 1; fi
  jq -e '.verdict == "incompatible" and .clientExit == 42' "$evidence/incompatible-schema.json" >/dev/null
  record incompatible-rollback blocked_before_launch
  pg_sql "$clone" <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE public.wallet_hold RENAME COLUMN incompatible_held_credits TO held_credits;
UPDATE public.wallet_account SET available_credits = available_credits + 1;
COMMIT;
SQL
  snapshot "$clone" "$evidence/unbalanced-copy.json"
  local rc=0
  node "$recovery_dir/check.mjs" compare "$evidence/before.json" "$evidence/unbalanced-copy.json" \
    > "$evidence/unbalanced-reconciliation.json" || rc=$?
  [[ $rc == 1 ]]
  jq -e '.passed == false and .lostCommittedWork == 0 and .reasons == ["wallet"]' \
    "$evidence/unbalanced-reconciliation.json" >/dev/null
  record unbalanced-ledger rejected
}

recovery() {
  local workspace task_run engine_run deletion completion sentinel
  workspace=$(cat "$state/recovery-workspace")
  task_run=$(cat /proc/sys/kernel/random/uuid)
  engine_run=$(cat /proc/sys/kernel/random/uuid)
  deletion=$(cat /proc/sys/kernel/random/uuid)
  completion=$(cat /proc/sys/kernel/random/uuid)
  sentinel=$(cat /proc/sys/kernel/random/uuid)
  local n_spa n_id next_spa next_id sql
  n_spa=$(jq -er .spaIndexSha256 "$evidence/version-n.json")
  n_id=$(jq -er .imageId "$evidence/version-n.json")
  next_spa=$(jq -er .spaIndexSha256 "$evidence/version-next.json")
  next_id=$(jq -er .imageId "$evidence/version-next.json")
  sql=$(jq -er .next.overlays.migrationSha256 "$evidence/versions.json")
  fixture_probe web saas-api "$n_spa"
  [[ $(docker inspect --format '{{.Image}} {{.State.Running}}' "$project-saas-worker") == "$n_id true" ]]
  mark_time n_ready
  seed_pending
  deadline=$((SECONDS+45))
  await_local inflight-committed pending_observed
  mark_time inflight_snapshot
  timeout -k 1s 12s docker rm -f "$project-saas-api" >/dev/null
  mark_time adoption_frozen

  timeout -k 2s 60s docker run --rm --name "$project-migrate-next" --label "$label" --network "$network" \
    --dns 192.0.2.53 --cap-drop ALL --security-opt no-new-privileges -u "$uid_gid" -e HOME=/tmp \
    -e DATABASE_URL="$(db_url ci_saas_owner saas_owner "$sdb")" "${prisma_env[@]}" -v "$state/prisma:/prisma:ro" \
    "$next_image" node apps/server/node_modules/prisma/build/index.js migrate deploy \
    --schema apps/server/prisma/schema.prisma > "$state/migrate-next.log" 2>&1
  [[ $(pg_sql "$sdb" -Atc "SELECT checksum FROM _prisma_migrations WHERE migration_name='$migration'
    AND finished_at IS NOT NULL AND rolled_back_at IS NULL") == "$sql" ]]
  mark_time migration_applied
  record additive-migration applied

  local saas_image="$next_image"
  start_saas_application candidate-web main
  # The normal worker entry point rejects this configuration before polling or side effects.
  start_saas_application candidate-worker worker -e PROCESS_ROLE=ci_invalid_role
  deadline=$((SECONDS+35))
  await_local candidate-worker-exit worker_exited
  mark_time candidate_failure_detected
  await_local candidate-web fixture_probe web candidate-web "$next_spa"
  candidate_adoption "$next_spa" "$next_id"
  mark_time adoption_rejected
  record candidate-adoption blocked
  timeout -k 1s 12s docker rm -f "$project-candidate-web" "$project-candidate-worker" >/dev/null
  snapshot "$sdb" "$evidence/after-rejection.json"
  jq -e --slurpfile before "$evidence/before.json" '. == $before[0]' "$evidence/after-rejection.json" >/dev/null

  saas_image="$project-n:bundle"
  compatibility_gate "$sdb" compatible-schema.json
  mark_time fallback_schema_compatible
  enqueue_deletion "$sentinel"
  start_saas_application saas-api main
  start_saas_application saas-worker worker
  deadline=$((SECONDS+55))
  await_local n-restored restored "$n_spa" "$n_id"
  mark_time n_recovered_ready
  [[ $(pg_sql "$sdb" -Atc "SELECT checksum FROM _prisma_migrations WHERE migration_name='$migration'
    AND finished_at IS NOT NULL AND rolled_back_at IS NULL") == "$sql" ]]
  await_local reconcile reconciled
  # Let the worker tick again before reading the final counts.
  sleep 4
  reconciled
  mark_time reconciliation_complete
  negative_controls
  mark_time controls_complete
}
