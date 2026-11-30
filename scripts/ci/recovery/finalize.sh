#!/usr/bin/env bash
set -Eeuo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${STACK_SCENARIO:-} == recovery ]]
[[ ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ ]]
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
evidence="${RUNNER_TEMP:?}/ci6a-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-recovery-evidence"
mkdir -p "$evidence"
cleanup=0
timeout -k 3s 155s bash "$here/../real-stack/launcher.sh" finalize || cleanup=$?
read_evidence() {
  if [[ -s "$evidence/$1" ]]; then jq -cs . "$evidence/$1"; else echo '[]'; fi
}
jq -n --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" \
  --arg harness "$(git -C "$here" rev-parse HEAD)" --arg originalOutcome "${STACK_OUTCOME:-unknown}" \
  --argjson cleanupExit "$cleanup" --argjson base "$(read_evidence receipt.json)" \
  --argjson checks "$(read_evidence checks.jsonl)" --argjson versions "$(read_evidence versions.json)" --argjson timeline "$(read_evidence timeline.jsonl)" \
  --argjson candidate "$(read_evidence candidate-adoption.json)" --argjson observed "$(read_evidence candidate-observed.json)" \
  --argjson compatibility "$(read_evidence compatible-schema.json)" --argjson incompatible "$(read_evidence incompatible-schema.json)" \
  --argjson before "$(read_evidence before.json)" --argjson frozen "$(read_evidence after-rejection.json)" \
  --argjson after "$(read_evidence after.json)" --argjson reconciliation "$(read_evidence reconciliation.json)" \
  --argjson unbalanced "$(read_evidence unbalanced-reconciliation.json)" '
  ($timeline | map(select(.stage == "candidate_failure_detected")) | first) as $failure |
  ($timeline | map(select(.stage == "n_recovered_ready")) | first) as $restored |
  {
    schemaVersion: 1, $run, $attempt, $harness,
    outcome: (if $cleanupExit == 0 then $originalOutcome else "failure" end),
    failurePhase: ($base[0].failurePhase //
      (if $cleanupExit != 0 then "cleanup" elif $originalOutcome == "success" then null else "setup_or_cancelled" end)),
    injectedFailureStage: $failure.stage,
    lastCompletedStage: $timeline[-1].stage,
    cleanup: {
      passed: ($cleanupExit == 0 and $base[0].cleanupFailed == false), exit: $cleanupExit,
      docker: ($checks | map(select(.check | startswith("cleanup-"))))
    },
    versions: $versions[0], $timeline,
    rtoSeconds: (if $failure and $restored then ($restored.monotonicMs - $failure.monotonicMs) / 1000 else null end),
    rpoLostCommittedWork: $reconciliation[0].lostCommittedWork,
    candidate: { observations: $observed[0], verdict: $candidate[0] },
    rollbackSchema: $compatibility[0],
    reconciliation: { before: $before[0], afterRejection: $frozen[0], after: $after[0], verdict: $reconciliation[0] },
    negativeControls: { incompatibleSchema: $incompatible[0], unbalancedCopy: $unbalanced[0] }
  }' > "$evidence/recovery-receipt.json"
{
  echo '## SaaS 版本恢复演练'
  echo
  jq -r '
    "- 状态 \(.outcome)，清理 \(.cleanup.passed)",
    "- RTO \(.rtoSeconds // "未测得") 秒，RPO 丢失 \(.rpoLostCommittedWork // "未测得") 项已提交工作",
    "- N 与 N+1 \(.versions.n.sourceSha // "未构建") / \(.versions.next.sourceSha // "未构建")",
    "- N+1 资格 \(.candidate.verdict.eligible | tostring)，回切兼容性 \(.rollbackSchema.verdict // "未测得")",
    "- 对账通过 \(.reconciliation.verdict.passed | tostring)，不兼容反例 \(.negativeControls.incompatibleSchema.verdict // "未测得")，坏账反例 \(.negativeControls.unbalancedCopy.passed | tostring)"
  ' "$evidence/recovery-receipt.json"
} >> "${GITHUB_STEP_SUMMARY:?}"
(( cleanup == 0 ))
