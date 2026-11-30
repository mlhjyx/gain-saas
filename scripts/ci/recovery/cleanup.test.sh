#!/usr/bin/env bash
# Reproduce Docker cleanup signals without using the Docker daemon.
set -Eeuo pipefail
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/bin"

cat > "$tmp/bin/timeout" <<'MOCK'
#!/usr/bin/env bash
[[ $1 != -k ]] || shift 2
duration=${1%s}
shift
if [[ $1 == docker && $2 == image && $3 == rm && $duration -lt 20 ]]; then
  exit 124
fi
exec "$@"
MOCK
cat > "$tmp/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1 $2" in
  'ps -aq'|'network ls'|'volume ls'|'image ls')
    [[ ${!#} == 'label=ci.gain.real-stack=ci6a-123-1-recovery' ]] || exit 50
    if [[ $1 == image ]]; then
      if [[ -e $MOCK_ROOT/removed ]]; then
        if [[ $CONTROL == unreadable ]]; then exit 69; fi
      else
        printf '%s\n' run-image-1 run-image-2
      fi
    fi
    ;;
  'image rm')
    [[ $* == 'image rm --no-prune run-image-1 run-image-2' ]] || exit 51
    if [[ $CONTROL != residual ]]; then touch "$MOCK_ROOT/removed"; fi
    if [[ $CONTROL == late_exit ]]; then exit 124; fi
    ;;
  *) exit 52 ;;
esac
MOCK
chmod u+x "$tmp/bin/"*
export PATH="$tmp/bin:$PATH" GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted \
  STACK_SCENARIO=recovery GITHUB_RUN_ID=123 GITHUB_RUN_ATTEMPT=1 STACK_OUTCOME=success

for CONTROL in removed late_exit residual unreadable; do
  export CONTROL MOCK_ROOT="$tmp/$CONTROL"
  export RUNNER_TEMP="$MOCK_ROOT"
  mkdir -p "$RUNNER_TEMP/ci6a-123-1-recovery"
  rc=0
  bash "$here/../real-stack/launcher.sh" finalize || rc=$?
  receipt="$RUNNER_TEMP/ci6a-123-1-recovery-evidence/receipt.json"
  [[ ! -e "$RUNNER_TEMP/ci6a-123-1-recovery" ]]
  case "$CONTROL" in
    removed) expected='found=2,removeExit=0,remaining=0'; expected_rc=0 ;;
    late_exit) expected='found=2,removeExit=124,remaining=0'; expected_rc=0 ;;
    residual) expected='found=2,removeExit=0,remaining=2'; expected_rc=1 ;;
    unreadable) expected='found=2,removeExit=0,verification=unavailable'; expected_rc=1 ;;
  esac
  [[ $rc == "$expected_rc" ]]
  jq -e --arg result "$expected" --argjson rc "$expected_rc" '
    .cleanupFailed == ($rc != 0) and
    any(.checks[]; .check == "cleanup-image" and .result == $result)
  ' "$receipt" >/dev/null
  printf 'cleanup %s checked\n' "$CONTROL"
done
