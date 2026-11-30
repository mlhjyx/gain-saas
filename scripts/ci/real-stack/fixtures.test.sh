#!/usr/bin/env bash
# Local syntax and fixture layout check. Does not invoke Docker or sudo.
set -euo pipefail
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
project=ci6a-layout-check
sudo() { [[ $1 == -n && ( $2 == chown || $2 == chmod ) ]]; }

for scenario in baseline expired; do
  state="$temp/$scenario"
  mkdir "$state"
  source "$here/stack.sh"
  (umask 0002 && fixture_secrets)
  [[ $(stat -c %a "$salt/temporal") == 700 ]]
  [[ $(stat -c %a "$salt/temporal/internode-ca.crt") == 644 ]]
  for name in minio redis temporal customer; do
    [[ -d "$salt/$name" && -s "$salt/values/$name" ]]
  done
  openssl verify -purpose sslclient -CAfile "$salt/ca.crt" "$salt/customer/tls.crt" >/dev/null
  openssl verify -purpose sslserver -CAfile "$salt/temporal/internode-ca.crt" "$salt/temporal/internode.crt" >/dev/null
  if [[ $scenario == expired ]]; then
    if openssl x509 -noout -checkend 1 -in "$salt/issuer/tls.crt" >/dev/null; then
      exit 1
    fi
  else
    openssl verify -purpose sslserver -CAfile "$salt/ca.crt" "$salt/issuer/tls.crt" >/dev/null
  fi
done
