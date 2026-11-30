# shellcheck shell=bash
# Sourced in a subshell by stack.sh business_scenarios() on a hosted runner.
# Runs PR 6c finance cross-DB regression against the resolved SaaS main ($saas)
# and the resolved Backend main ($engine), reusing built artifacts and pulled pgvector image.

verify_finance_cleanup() {
  local sentinel=${CLEANUP_SENTINEL_PROJECT:-$project}
  local target_run="${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
  local docker_cmd=${REAL_DOCKER:-docker}
  local evidence_mjs=${EVIDENCE_MJS:-${here:+${here}/evidence.mjs}}
  evidence_mjs=${evidence_mjs:-scripts/ci/real-stack/evidence.mjs}
  local fmt='{"id":{{json .ID}},"names":{{json .Names}},"state":{{json .State}},"sentinel":{{json (.Label "ci.gain.real-stack")}},"run6b":{{json (.Label "ci.gain.outreach-identity.run")}},"run6c":{{json (.Label "ci.gain.finance-crossdb.run")}}}'
  local out_file err_file found="" remaining="" inspect_rc=0 remove_rc=0 remaining_count=0
  local -a ids=() rem_ids=()

  out_file=$(mktemp)
  err_file=$(mktemp)
  if ! timeout -k 1s 10s "$docker_cmd" ps -a --format "$fmt" >"$out_file" 2>"$err_file" || [[ -s $err_file ]]; then
    rm -f "$out_file" "$err_file"
    record finance-crossdb-cleanup inventory_failed
    return 1
  fi
  found=$(node "$evidence_mjs" inspect-inventory "$sentinel" run6c "$target_run" < "$out_file") || inspect_rc=$?
  rm -f "$out_file" "$err_file"
  if (( inspect_rc == 0 )); then
    record finance-crossdb-cleanup clean
    return 0
  fi
  if (( inspect_rc != 3 )) || [[ -z $found ]]; then
    record finance-crossdb-cleanup inventory_failed
    return 1
  fi
  mapfile -t ids <<< "$found"
  timeout -k 2s 20s "$docker_cmd" rm -fv "${ids[@]}" >/dev/null 2>&1 || remove_rc=$?
  out_file=$(mktemp)
  err_file=$(mktemp)
  if ! timeout -k 1s 10s "$docker_cmd" ps -a --format "$fmt" >"$out_file" 2>"$err_file" || [[ -s $err_file ]]; then
    rm -f "$out_file" "$err_file"
    record finance-crossdb-cleanup "leftover_found=${#ids[@]},removeExit=${remove_rc},verification=unavailable"
    return 1
  fi
  inspect_rc=0
  remaining=$(node "$evidence_mjs" inspect-inventory "$sentinel" run6c "$target_run" < "$out_file") || inspect_rc=$?
  rm -f "$out_file" "$err_file"
  if (( inspect_rc != 0 && inspect_rc != 3 )); then
    record finance-crossdb-cleanup "leftover_found=${#ids[@]},removeExit=${remove_rc},verification=unavailable"
    return 1
  fi
  if [[ -n $remaining ]]; then
    mapfile -t rem_ids <<< "$remaining"
    remaining_count=${#rem_ids[@]}
  fi
  record finance-crossdb-cleanup "leftover_found=${#ids[@]},removeExit=${remove_rc},remaining=${remaining_count}"
  return 1
}

run_finance_crossdb_scenario() {
  local started=$SECONDS
  export DOCKER_CONTEXT=default
  unset DOCKER_HOST DOCKER_TLS_VERIFY DOCKER_CERT_PATH
  export CI=true
  export SAAS_ROOT="$saas"
  export ENGINE_CHECKOUT="$engine"
  export EVIDENCE_DIR="$state/finance-crossdb-evidence"
  export PRISMA_QUERY_ENGINE_LIBRARY="$state/prisma/libquery_engine.so.node"
  export PRISMA_SCHEMA_ENGINE_BINARY="$state/prisma/schema-engine"
  export PRISMA_SKIP_POSTINSTALL_GENERATE=1

  local pw_started=$SECONDS pw_rc=0
  if [[ ${PW_CACHE_HIT:-} == true ]] && [[ -d "${HOME}/.cache/ms-playwright" ]] && find "${HOME}/.cache/ms-playwright" -maxdepth 1 -mindepth 1 -name 'chromium*' 2>/dev/null | grep -q .; then
    (cd "$saas" && timeout -k 10s 180s ./node_modules/.bin/playwright install-deps chromium) \
      >"$state/playwright-setup.log" 2>&1 || pw_rc=$?
  else
    (cd "$saas" && timeout -k 10s 300s ./node_modules/.bin/playwright install --with-deps chromium) \
      >"$state/playwright-setup.log" 2>&1 || pw_rc=$?
  fi
  record finance-playwright-setup "$([[ $pw_rc == 0 ]] && echo "ready_in_$((SECONDS - pw_started))s" || echo failed)"

  local unit_rc=0
  (cd "$saas" && timeout -k 5s 60s node --test scripts/ci/finance-crossdb/assertions.test.mjs) \
    >"$state/finance-crossdb-unit.log" 2>&1 || unit_rc=$?
  record finance-crossdb-unit "$([[ $unit_rc == 0 ]] && echo pass || echo failed)"

  mkdir -p "$EVIDENCE_DIR"
  local harness_rc=0
  if [[ $pw_rc == 0 ]]; then
    (cd "$saas" && timeout -k 10s 300s node scripts/ci/finance-crossdb/harness.mjs) \
      >"$state/finance-crossdb-harness.log" 2>&1 || harness_rc=$?
  else
    harness_rc=1
  fi
  record finance-crossdb-harness "$([[ $harness_rc == 0 ]] && echo pass || echo failed)"

  local receipt_file="$evidence/finance-crossdb-receipt.json"
  local assertions_file="$evidence/finance-crossdb-assertions.json"
  if [[ -f "$EVIDENCE_DIR/receipt.json" ]]; then
    cp "$EVIDENCE_DIR/receipt.json" "$receipt_file"
  fi
  if [[ -f "$EVIDENCE_DIR/assertions.json" ]]; then
    cp "$EVIDENCE_DIR/assertions.json" "$assertions_file"
  fi

  local cleanup_rc=0
  verify_finance_cleanup || cleanup_rc=$?

  local bind_rc=0 digest_lines check result
  digest_lines=$(node "$here/evidence.mjs" bind-6c "$receipt_file" "$assertions_file") || bind_rc=$?
  while IFS=$'\t' read -r check result; do
    [[ -n $check && -n $result ]] || continue
    record "$check" "$result"
  done <<< "$digest_lines"

  local emit_rc=0 parsed_lines
  parsed_lines=$(node "$here/evidence.mjs" emit-6c "$receipt_file" "$assertions_file") || emit_rc=$?
  while IFS=$'\t' read -r check result; do
    [[ -n $check && -n $result ]] || continue
    record "$check" "$result"
  done <<< "$parsed_lines"

  record finance-crossdb-duration "$((SECONDS - started))s"
  [[ $pw_rc == 0 && $unit_rc == 0 && $harness_rc == 0 && $cleanup_rc == 0 && $bind_rc == 0 && $emit_rc == 0 ]]
}

run_finance_crossdb_scenario
