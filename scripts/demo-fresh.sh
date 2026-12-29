#!/usr/bin/env bash
# Self-contained judge demo: creates its own testnet identities, deploys a fresh token and
# escrow with tsoroban, funds the escrow and releases it through the generated TypeScript
# bindings. No pre-existing key, contract or address is required.
set -euo pipefail
cd "$(dirname "$0")/.."

NETWORK="testnet"
OUT="${OUT_DIR:-out}"
BUYER_ALIAS="${BUYER_ALIAS:-tso-judge}"
SELLER_ALIAS="${SELLER_ALIAS:-tso-judge-seller}"
DEMO_AMOUNT="${DEMO_AMOUNT:-250000}"
FUND_AMOUNT="${FUND_AMOUNT:-1000000}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/tsoroban-target}"

# The public RPC sometimes rejects a simulation with "preflight queue full". That happens before the
# rejected transaction is sent, so running the same command again is safe. Nothing else is retried.
retry() {
  local out err rc attempt
  err=$(mktemp)
  for attempt in 1 2 3 4 5; do
    rc=0
    out=$("$@" 2>"$err") || rc=$?
    if [ "$rc" -ne 0 ] && [ "$attempt" -lt 5 ] && grep -q "preflight queue full" <<<"$out$(cat "$err")"; then
      echo "RPC busy, retrying ($attempt/4)" >&2
      sleep $((attempt * 3))
      continue
    fi
    break
  done
  cat "$err" >&2
  rm -f "$err"
  printf '%s\n' "$out"
  return "$rc"
}

for tool in node npm stellar cargo rustup; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "missing required tool: $tool" >&2
    exit 1
  fi
done

echo "== build tsoroban and the demo client"
npm run build >/dev/null
npm --prefix demo install --silent --no-fund --no-audit
npm --prefix demo run build >/dev/null

echo "== ensure testnet identities"
if ! stellar keys address "$BUYER_ALIAS" >/dev/null 2>&1; then
  stellar keys generate "$BUYER_ALIAS" --network "$NETWORK" --fund >/dev/null
fi
if ! stellar keys address "$SELLER_ALIAS" >/dev/null 2>&1; then
  stellar keys generate "$SELLER_ALIAS" --network "$NETWORK" >/dev/null
fi
BUYER=$(stellar keys address "$BUYER_ALIAS")
SELLER=$(stellar keys address "$SELLER_ALIAS")

SUFFIX=$(date +%s)
TOKEN_ALIAS="tso-token-$SUFFIX"
ESCROW_ALIAS="tso-escrow-$SUFFIX"

echo "== deploy token from examples/token/token.ts"
TOKEN_ID=$(retry node dist/src/cli.js deploy examples/token/token.ts --out "$OUT" --network "$NETWORK" \
  --source "$BUYER_ALIAS" --alias "$TOKEN_ALIAS" \
  -- --admin "$BUYER" --decimals 7 --name "Judge Token" --symbol JDG \
  | sed -n 's/^contract: //p')
echo "token:  $TOKEN_ID (alias $TOKEN_ALIAS)"

echo "== deploy escrow from examples/escrow/escrow.ts"
DEADLINE=$(($(date +%s) + 3600))
ESCROW_ID=$(retry node dist/src/cli.js deploy examples/escrow/escrow.ts --out "$OUT" --network "$NETWORK" \
  --source "$BUYER_ALIAS" --alias "$ESCROW_ALIAS" \
  -- --buyer "$BUYER" --seller "$SELLER" --token "$TOKEN_ID" --amount "$DEMO_AMOUNT" --deadline "$DEADLINE" \
  | sed -n 's/^contract: //p')
echo "escrow: $ESCROW_ID (alias $ESCROW_ALIAS)"

echo "== mint and fund"
retry stellar contract invoke --id "$TOKEN_ALIAS" --network "$NETWORK" --source "$BUYER_ALIAS" --send=yes \
  -- mint --to "$BUYER" --amount "$FUND_AMOUNT" >/dev/null
retry stellar contract invoke --id "$ESCROW_ALIAS" --network "$NETWORK" --source "$BUYER_ALIAS" --send=yes \
  -- fund >/dev/null

echo "== run the typed-client demo (releases the escrow)"
echo ""
TOKEN_ID="$TOKEN_ID" ESCROW_ID="$ESCROW_ID" DEMO_SOURCE="$BUYER_ALIAS" DEMO_SELLER="$SELLER" \
  node demo/dist/index.js
