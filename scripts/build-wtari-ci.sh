#!/usr/bin/env bash
set -euo pipefail

networks=$(jq -sr '
  if length == 1 and (.[0] | type) == "object" then .[0] else
    error("expected one network registry object")
  end
  | to_entries[]
  | if (.value | type) == "object" then . else
      error("expected a network registry object for \(.key)")
    end
  | select(.value | has("wTARIBridge"))
  | if (.key | test("\\A[a-z0-9][a-z0-9-]*\\z"))
    and (.value.wTARIBridge | type == "object" and keys == ["address", "startBlock"]
      and (.address | type == "string" and test("\\A0x[0-9a-fA-F]{40}\\z"))
      and (.startBlock | type == "number" and . >= 0 and . <= 9007199254740991 and floor == .)) then
      .key
    else
      error("invalid wTARI entry for \(.key)")
    end
' networks.json)
pnpm codegen:wtari
if [ -z "$networks" ]; then
  pnpm build:wtari
else
  # Graph CLI rewrites its input manifest when selecting a network.
  manifest=$(mktemp .subgraph.wtari.XXXXXX)
  trap 'rm -f -- "$manifest"' EXIT
  cp subgraph.wtari.yaml "$manifest"
  while IFS= read -r network; do
    echo "Building wTARI for $network"
    pnpm exec graph build "$manifest" --network "$network"
  done <<< "$networks"
fi
