# shellcheck shell=bash
# Sourced in a subshell by stack.sh scenarios() on a hosted runner.
# Runs PR 6c finance cross-DB regression against the resolved SaaS main ($saas)
# and the resolved Backend main ($engine), reusing built artifacts and pulled pgvector image.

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

  local cleanup_rc=0 leftover
  leftover=$(docker ps -aq --filter "label=ci.gain.finance-crossdb.run=${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}" 2>/dev/null || true)
  if [[ -n $leftover ]]; then
    # shellcheck disable=SC2086
    docker rm -fv $leftover >/dev/null 2>&1 || true
    cleanup_rc=1
  fi
  record finance-crossdb-cleanup "$([[ $cleanup_rc == 0 ]] && echo clean || echo failed)"

  local emit_rc=0 parsed_lines check result
  parsed_lines=$(node "$here/evidence.mjs" emit-6c "$receipt_file" "$assertions_file") || emit_rc=$?
  while IFS=$'\t' read -r check result; do
    [[ -n $check && -n $result ]] || continue
    record "$check" "$result"
  done <<< "$parsed_lines"

  record finance-crossdb-duration "$((SECONDS - started))s"
  [[ $pw_rc == 0 && $unit_rc == 0 && $harness_rc == 0 && $cleanup_rc == 0 && $emit_rc == 0 ]]
}

run_finance_crossdb_scenario
