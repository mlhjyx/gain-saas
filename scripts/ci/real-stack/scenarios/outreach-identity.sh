# shellcheck shell=bash
# Sourced in a subshell by stack.sh business_scenarios() on a hosted runner.
# Runs PR 6b outreach & identity entry points against the resolved & built SaaS main ($saas).

verify_outreach_cleanup() {
  local found remaining remove_rc=0 remaining_count=0
  local -a ids=() rem_ids=()
  if ! found=$(timeout -k 1s 10s docker ps -aq --filter 'name=^/?gain-attribution-' 2>/dev/null); then
    record outreach-identity-cleanup inventory_failed
    return 1
  fi
  if [[ -z $found ]]; then
    record outreach-identity-cleanup clean
    return 0
  fi
  mapfile -t ids <<< "$found"
  timeout -k 2s 20s docker rm -fv "${ids[@]}" >/dev/null 2>&1 || remove_rc=$?
  if ! remaining=$(timeout -k 1s 10s docker ps -aq --filter 'name=^/?gain-attribution-' 2>/dev/null); then
    record outreach-identity-cleanup "leftover_found=${#ids[@]},removeExit=${remove_rc},verification=unavailable"
    return 1
  fi
  if [[ -n $remaining ]]; then
    mapfile -t rem_ids <<< "$remaining"
    remaining_count=${#rem_ids[@]}
  fi
  record outreach-identity-cleanup "leftover_found=${#ids[@]},removeExit=${remove_rc},remaining=${remaining_count}"
  return 1
}

run_outreach_identity_scenario() {
  local started=$SECONDS
  mkdir -p "$state/bin"
  printf '%s\n' '#!/bin/sh' "exec node \"$state/pnpm/bin/pnpm.cjs\" \"\$@\"" > "$state/bin/pnpm"
  chmod 755 "$state/bin/pnpm"

  export PATH="$state/bin:$PATH"
  export DOCKER_CONTEXT=default
  unset DOCKER_HOST DOCKER_TLS_VERIFY DOCKER_CERT_PATH
  export PRISMA_QUERY_ENGINE_LIBRARY="$state/prisma/libquery_engine.so.node"
  export PRISMA_SCHEMA_ENGINE_BINARY="$state/prisma/schema-engine"
  export PRISMA_SKIP_POSTINSTALL_GENERATE=1

  local probe_rc=0
  (cd "$saas" && timeout -k 5s 60s node --test scripts/ci/real-stack/probe.test.mjs) \
    >"$state/outreach-probe.log" 2>&1 || probe_rc=$?
  record outreach-probe "$([[ $probe_rc == 0 ]] && echo pass || echo failed)"

  local test_rc=0
  local tap_file="$evidence/outreach-identity.tap"
  local receipt_file="$evidence/outreach-identity-receipt.json"
  : > "$tap_file"
  (
    cd "$saas"
    set -o pipefail
    timeout -k 10s 240s pnpm --filter @gain-saas/server exec node --test --test-reporter=tap test/outreach-identity.test.cjs |
      tee "$tap_file"
  ) || test_rc=$?

  local count_rc=0
  awk '
    /^    ok [0-9]+ - A[0-9][0-9]-[0-9][0-9] / && !/# (SKIP|TODO)/ { business++ }
    /^ok [0-9]+ - TCP-01 / && !/# (SKIP|TODO)/ { tcp++ }
    END {
      printf "Executed entry point tests: %d/12 business, %d/1 TCP\n", business, tcp
      if (business != 12 || tcp != 1) exit 1
    }
  ' "$tap_file" || count_rc=$?
  record outreach-identity-count "$([[ $count_rc == 0 ]] && echo 12/12_business_1/1_tcp || echo failed)"

  local cleanup_rc=0
  verify_outreach_cleanup || cleanup_rc=$?

  local bind_rc=0 digest_lines check result
  digest_lines=$(node "$here/evidence.mjs" bind-6b "$tap_file" "$receipt_file" "$probe_rc" "$test_rc" "$count_rc") || bind_rc=$?
  while IFS=$'\t' read -r check result; do
    [[ -n $check && -n $result ]] || continue
    record "$check" "$result"
  done <<< "$digest_lines"

  local emit_rc=0 parsed_lines
  parsed_lines=$(node "$here/evidence.mjs" emit-6b "$tap_file") || emit_rc=$?
  while IFS=$'\t' read -r check result; do
    [[ -n $check && -n $result ]] || continue
    record "$check" "$result"
  done <<< "$parsed_lines"

  record outreach-identity-duration "$((SECONDS - started))s"
  [[ $probe_rc == 0 && $test_rc == 0 && $count_rc == 0 && $cleanup_rc == 0 && $bind_rc == 0 && $emit_rc == 0 ]]
}

run_outreach_identity_scenario
