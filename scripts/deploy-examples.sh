#!/usr/bin/env bash
# Deploys the ten examples to a Stellar network with `tsoroban deploy` and runs a smoke test
# on each one. Requires: npm deps, Rust stable with wasm32v1-none, and the stellar CLI on PATH.
set -euo pipefail
cd "$(dirname "$0")/.."

NETWORK="${NETWORK:-testnet}"
OUT="${OUT_DIR:-out}"
DEPLOYER="${DEPLOYER:-dev}"
SELLER="${SELLER:-alice}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/tsoroban-target}"

npm run build >/dev/null

ensure_key() {
  local alias="$1"
  if ! stellar keys address "$alias" >/dev/null 2>&1; then
    stellar keys generate "$alias" --network "$NETWORK" --fund >/dev/null
  fi
}

ensure_key "$DEPLOYER"
ensure_key "$SELLER"

DEPLOYER_ADDR=$(stellar keys address "$DEPLOYER")
SELLER_ADDR=$(stellar keys address "$SELLER")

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

deploy() {
  local file="$1" alias="$2"
  shift 2
  retry node dist/src/cli.js deploy "$file" --out "$OUT" --network "$NETWORK" --source "$DEPLOYER" --alias "$alias" -- "$@" \
    | sed -n 's/^contract: //p'
}

invoke() {
  local id="$1"
  shift
  retry stellar contract invoke --id "$id" --network "$NETWORK" --source "$DEPLOYER" "$@"
}

echo "== counter"
COUNTER_ID=$(deploy examples/counter/counter.ts tso-counter)
echo "counter: $COUNTER_ID"
invoke tso-counter --send=yes -- increment >/dev/null
COUNTER_VALUE=$(invoke tso-counter -- value | tail -1 | tr -d '"')
echo "counter value: $COUNTER_VALUE"
test "$COUNTER_VALUE" = "1"

echo "== token"
TOKEN_ID=$(deploy examples/token/token.ts tso-token \
  --admin "$DEPLOYER_ADDR" --decimals 7 --name "Tsoroban Token" --symbol TSO)
echo "token: $TOKEN_ID"
invoke tso-token --send=yes -- mint --to "$DEPLOYER_ADDR" --amount 10000000 >/dev/null
BALANCE=$(invoke tso-token -- balance --owner "$DEPLOYER_ADDR" | tail -1 | tr -d '"')
echo "token balance: $BALANCE"
test "$BALANCE" = "10000000"

echo "== escrow"
DEADLINE=$(($(date +%s) + 86400))
ESCROW_ID=$(deploy examples/escrow/escrow.ts tso-escrow \
  --buyer "$DEPLOYER_ADDR" --seller "$SELLER_ADDR" --token "$TOKEN_ID" \
  --amount 1000000 --deadline "$DEADLINE")
echo "escrow: $ESCROW_ID"
invoke tso-escrow --send=yes -- fund >/dev/null
ESCROW_BALANCE=$(invoke tso-token -- balance --owner "$ESCROW_ID" | tail -1 | tr -d '"')
echo "escrow token balance after fund: $ESCROW_BALANCE"
test "$ESCROW_BALANCE" = "1000000"
invoke tso-escrow --send=yes -- release >/dev/null
ESCROW_BALANCE=$(invoke tso-token -- balance --owner "$ESCROW_ID" | tail -1 | tr -d '"')
echo "escrow token balance after release: $ESCROW_BALANCE"
test "$ESCROW_BALANCE" = "0"

echo "== registry"
REGISTRY_ID=$(deploy examples/registry/registry.ts tso-registry --capacity 10)
echo "registry: $REGISTRY_ID"
invoke tso-registry --send=yes -- register --owner "$DEPLOYER_ADDR" --score 5 >/dev/null
HAS=$(invoke tso-registry -- has --owner "$DEPLOYER_ADDR" | tail -1 | tr -d '"')
echo "registry has deployer: $HAS"
test "$HAS" = "true"
BUMPED=$(invoke tso-registry --send=yes -- bump --owner "$DEPLOYER_ADDR" --by 3 | tail -1 | tr -d '"')
echo "registry bump result: $BUMPED"
test "$BUMPED" = "8"
SCORE=$(invoke tso-registry -- scoreOf --owner "$DEPLOYER_ADDR" | tail -1 | tr -d '"')
echo "registry score: $SCORE"
test "$SCORE" = "8"
TOTAL=$(invoke tso-registry -- count | tail -1 | tr -d '"')
echo "registry count: $TOTAL"
test "$TOTAL" = "1"

echo "== order"
ORDER_ID=$(deploy examples/order/order.ts tso-order --buyer "$DEPLOYER_ADDR")
echo "order: $ORDER_ID"
STATUS=$(invoke tso-order -- statusOf | tail -1 | tr -d '"')
echo "order status after deploy: $STATUS"
test "$STATUS" = "Created"
invoke tso-order --send=yes -- addLine --index 1 --sku 42 --qty 5 >/dev/null
TOTAL=$(invoke tso-order -- totalQty | tail -1 | tr -d '"')
echo "order total: $TOTAL"
test "$TOTAL" = "5"
invoke tso-order --send=yes -- pay >/dev/null
STATUS=$(invoke tso-order -- statusOf | tail -1 | tr -d '"')
echo "order status after pay: $STATUS"
test "$STATUS" = "Paid"
invoke tso-order --send=yes -- ship >/dev/null
STATUS=$(invoke tso-order -- statusOf | tail -1 | tr -d '"')
echo "order status after ship: $STATUS"
test "$STATUS" = "Shipped"
LINE_STATUS=$(invoke tso-order -- lineStatus --index 1 | tail -1 | tr -d '"')
echo "order line status: $LINE_STATUS"
test "$LINE_STATUS" = "Created"

echo "== vault (cross-contract client)"
VAULT_ID=$(deploy examples/vault/vault.ts tso-vault --owner "$DEPLOYER_ADDR" --token "$TOKEN_ID")
echo "vault: $VAULT_ID"
SHARE=$(invoke tso-vault --send=yes -- deposit --from "$DEPLOYER_ADDR" --amount 1000 | tail -1 | tr -d '"')
echo "vault share after deposit: $SHARE"
test "$SHARE" = "1000"
VAULT_BAL=$(invoke tso-vault -- tokenBalance | tail -1 | tr -d '"')
echo "vault token balance: $VAULT_BAL"
test "$VAULT_BAL" = "1000"
WITHDRAWN=$(invoke tso-vault --send=yes -- withdraw --to "$DEPLOYER_ADDR" --amount 400 | tail -1 | tr -d '"')
echo "vault share after withdraw: $WITHDRAWN"
test "$WITHDRAWN" = "600"
VAULT_BAL=$(invoke tso-vault -- tokenBalance | tail -1 | tr -d '"')
echo "vault token balance after withdraw: $VAULT_BAL"
test "$VAULT_BAL" = "600"

echo "== notes (Vec, strings, for, tryCall)"
NOTES_ID=$(deploy examples/notes/notes.ts tso-notes --author "$DEPLOYER_ADDR" --label "board" --token "$TOKEN_ID")
echo "notes: $NOTES_ID"
ADDED=$(invoke tso-notes --send=yes -- add --author "$DEPLOYER_ADDR" --body "hello" --kind Text | tail -1 | tr -d '"')
echo "notes count after add: $ADDED"
test "$ADDED" = "1"
NOTE=$(invoke tso-notes -- noteAt --index 0 | tail -1 | tr -d '"')
echo "note 0: $NOTE"
test "$NOTE" = "hello"
HAS=$(invoke tso-notes -- hasNote --index 0 | tail -1 | tr -d '"')
echo "hasNote(0): $HAS"
test "$HAS" = "true"
invoke tso-notes --send=yes -- setTag --index 0 --tag "pinned" >/dev/null
TAG=$(invoke tso-notes -- tagAt --index 0 | tail -1 | tr -d '"')
echo "tag 0: $TAG"
test "$TAG" = "pinned"
PAID=$(invoke tso-notes --send=yes -- pay --from "$DEPLOYER_ADDR" --to "$DEPLOYER_ADDR" --amount 1 | tail -1 | tr -d '"')
echo "pay ok: $PAID"
test "$PAID" = "true"
FAILED=$(invoke tso-notes --send=yes -- pay --from "$DEPLOYER_ADDR" --to "$DEPLOYER_ADDR" --amount 999999999999999999 2>&1 | grep -c "Error(Contract, #3)" || true)
echo "pay failure surfaced as TransferFailed (#3): $FAILED"
test "$FAILED" -ge 1
BADAMT=$(invoke tso-notes --send=yes -- pay --from "$DEPLOYER_ADDR" --to "$DEPLOYER_ADDR" --amount=-5 2>&1 | grep -c "Error(Contract, #4)" || true)
echo "pay negative surfaced as BadAmount (#4): $BADAMT"
test "$BADAMT" -ge 1

echo "== board (payload enum + switch)"
BOARD_ID=$(deploy examples/board/board.ts tso-board --owner "$DEPLOYER_ADDR" --name "board")
echo "board: $BOARD_ID"
DESCRIBED=$(invoke tso-board -- describe --command '{"Rename":"admin"}' | tail -1 | tr -d '"')
echo "describe Rename(admin): $DESCRIBED"
test "$DESCRIBED" = "1"
MOVED=$(invoke tso-board --send=yes -- apply --command "{\"Add\":[\"$DEPLOYER_ADDR\",\"5\"]}" | tail -1 | tr -d '"')
echo "apply Add(5): $MOVED"
test "$MOVED" = "3"
BAL=$(invoke tso-board -- balanceOf --who "$DEPLOYER_ADDR" | tail -1 | tr -d '"')
echo "board balance: $BAL"
test "$BAL" = "5"
RENAMED=$(invoke tso-board --send=yes -- apply --command '{"Rename":"alpha"}' | tail -1 | tr -d '"')
echo "apply Rename(alpha): $RENAMED"
test "$RENAMED" = "2"
BOARD_NAME=$(invoke tso-board -- currentName | tail -1 | tr -d '"')
echo "board name: $BOARD_NAME"
test "$BOARD_NAME" = "alpha"
invoke tso-board --send=yes -- apply --command Pause >/dev/null
PAUSED=$(invoke tso-board -- isPaused | tail -1 | tr -d '"')
echo "board paused: $PAUSED"
test "$PAUSED" = "true"

echo "== staking (struct balance + time-based reward)"
STAKING_ID=$(deploy examples/staking/staking.ts tso-staking --owner "$DEPLOYER_ADDR" --token "$TOKEN_ID" --reward 10 --period 60)
echo "staking: $STAKING_ID"
STAKED=$(invoke tso-staking --send=yes -- stake --from "$DEPLOYER_ADDR" --amount 100 | tail -1 | tr -d '"')
echo "staking position: $STAKED"
UNSTAKED=$(invoke tso-staking --send=yes -- unstake --who "$DEPLOYER_ADDR" --amount 40 | tail -1 | tr -d '"')
echo "staking position after unstake: $UNSTAKED"
test "$UNSTAKED" = "60"
POOL=$(invoke tso-staking --send=yes -- fundRewards --from "$DEPLOYER_ADDR" --amount 10 | tail -1 | tr -d '"')
echo "staking reward pool: $POOL"
test "$POOL" = "10"
EARLY=$(invoke tso-staking --send=yes -- claim --who "$DEPLOYER_ADDR" 2>&1 | grep -c "Error(Contract, #3)" || true)
echo "staking early claim rejected with TooEarly (#3): $EARLY"
test "$EARLY" -ge 1

echo "== sep41 (complete SEP-41 token)"
SEP41_ID=$(deploy examples/sep41/sep41.ts tso-sep41 \
  --admin "$DEPLOYER_ADDR" --decimals 7 --name "Orbit Dollar" --symbol ORB)
echo "sep41: $SEP41_ID"
invoke tso-sep41 --send=yes -- mint --to "$DEPLOYER_ADDR" --amount 1000 >/dev/null
LIVE_UNTIL=$(($(retry stellar ledger latest --network "$NETWORK" | sed -n 's/^Sequence: //p') + 1000))
invoke tso-sep41 --send=yes -- approve --from "$DEPLOYER_ADDR" --spender "$SELLER_ADDR" --amount 500 --live_until_ledger "$LIVE_UNTIL" >/dev/null
# The seller signs: it spends 200 of the allowance.
retry stellar contract invoke --id tso-sep41 --network "$NETWORK" --source "$SELLER" --send=yes -- \
  transfer_from --spender "$SELLER_ADDR" --from "$DEPLOYER_ADDR" --to "$SELLER_ADDR" --amount 200 >/dev/null
ALLOWANCE=$(invoke tso-sep41 -- allowance --from "$DEPLOYER_ADDR" --spender "$SELLER_ADDR" | tail -1 | tr -d '"')
echo "sep41 allowance left: $ALLOWANCE"
test "$ALLOWANCE" = "300"
invoke tso-sep41 --send=yes -- transfer --from "$DEPLOYER_ADDR" --to "$SELLER_ADDR" --amount 100 >/dev/null
invoke tso-sep41 --send=yes -- burn --from "$DEPLOYER_ADDR" --amount 50 >/dev/null
SEP41_BALANCES="$(invoke tso-sep41 -- balance --id "$DEPLOYER_ADDR" | tail -1 | tr -d '"') $(invoke tso-sep41 -- balance --id "$SELLER_ADDR" | tail -1 | tr -d '"')"
echo "sep41 balances after transfer_from, transfer and burn: $SEP41_BALANCES"
test "$SEP41_BALANCES" = "650 300"

echo "== extend contract lifetimes (instances and wasm entries, ~58 days)"
# An instance is archived about 7 days after its last use. Extend every instance and wasm entry
# so the contracts stay live for judges and readers long after the deploy.
EXTEND_LEDGERS="${EXTEND_LEDGERS:-1000000}"
for id in "$COUNTER_ID" "$TOKEN_ID" "$ESCROW_ID" "$REGISTRY_ID" "$ORDER_ID" "$VAULT_ID" "$NOTES_ID" "$BOARD_ID" "$STAKING_ID" "$SEP41_ID"; do
  hash=$(retry stellar contract info hash --contract-id "$id" --network "$NETWORK")
  retry stellar contract extend --id "$id" --source "$DEPLOYER" --network "$NETWORK" --durability persistent --ledgers-to-extend "$EXTEND_LEDGERS" >/dev/null
  retry stellar contract extend --wasm-hash "$hash" --source "$DEPLOYER" --network "$NETWORK" --durability persistent --ledgers-to-extend "$EXTEND_LEDGERS" >/dev/null
  echo "extended: $id"
done

echo "deployed and verified: counter=$COUNTER_ID token=$TOKEN_ID escrow=$ESCROW_ID registry=$REGISTRY_ID order=$ORDER_ID vault=$VAULT_ID notes=$NOTES_ID board=$BOARD_ID staking=$STAKING_ID sep41=$SEP41_ID"
