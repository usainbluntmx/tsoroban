#!/usr/bin/env bash
# Self-contained SEP-41 demo: scaffolds the token from `tsoroban init --template sep41`, deploys it
# on testnet and walks the whole interface: mint, approve, transfer_from, transfer (including a
# muxed M... destination), burn, allowance and balances. No pre-existing key, contract or address is
# required: it creates its own testnet identities and a fresh token.
set -euo pipefail
cd "$(dirname "$0")/.."

NETWORK="testnet"
OUT="${OUT_DIR:-out}"
ADMIN_ALIAS="${ADMIN_ALIAS:-tso-sep41-admin}"
USER_ALIAS="${USER_ALIAS:-tso-sep41-user}"
NAME="${NAME:-Judge SEP-41}"
SYMBOL="${SYMBOL:-J41}"
DECIMALS="${DECIMALS:-7}"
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

echo "== build tsoroban (and the demo client, for the muxed address helper)"
npm run build >/dev/null
npm --prefix demo install --silent --no-fund --no-audit
npm --prefix demo run build >/dev/null

echo "== ensure testnet identities"
for alias in "$ADMIN_ALIAS" "$USER_ALIAS"; do
  if ! stellar keys address "$alias" >/dev/null 2>&1; then
    stellar keys generate "$alias" --network "$NETWORK" --fund >/dev/null
  fi
done
ADMIN=$(stellar keys address "$ADMIN_ALIAS")
USER=$(stellar keys address "$USER_ALIAS")
echo "admin: $ADMIN ($ADMIN_ALIAS)"
echo "user:  $USER ($USER_ALIAS)"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
SUFFIX=$(date +%s)
TOKEN_ALIAS="tso-sep41-$SUFFIX"
LEDGER=$(stellar ledger latest --network "$NETWORK" | sed -n 's/^Sequence: //p')
LIVE_UNTIL=$(($LEDGER + 2000))

echo "== scaffold the token with the sep41 template"
ROOT=$(pwd)
(cd "$WORK" && node "$ROOT/dist/src/cli.js" init sep41-demo --template sep41 >/dev/null)
SOURCE="$WORK/sep41-demo/sep41-demo.ts"
echo "project: $WORK/sep41-demo (sep41 template)"
node dist/src/cli.js check "$SOURCE"

echo "== deploy $NAME ($SYMBOL, $DECIMALS decimals)"
DEPLOY=$(retry node dist/src/cli.js deploy "$SOURCE" --out "$OUT" --network "$NETWORK" \
  --source "$ADMIN_ALIAS" --alias "$TOKEN_ALIAS" \
  -- --admin "$ADMIN" --decimals "$DECIMALS" --name "$NAME" --symbol "$SYMBOL")
TOKEN_ID=$(printf '%s\n' "$DEPLOY" | sed -n 's/^contract: //p')
DEPLOY_TX=$(printf '%s\n' "$DEPLOY" | sed -n 's/^tx: //p')
echo "token: $TOKEN_ID (alias $TOKEN_ALIAS)"
if [ -n "$DEPLOY_TX" ]; then
  echo "  deploy tx $DEPLOY_TX"
fi

send() {
  local source="$1"
  shift
  local out
  if ! out=$(retry node dist/src/cli.js invoke "$TOKEN_ALIAS" --network "$NETWORK" --source "$source" \
    --send=yes -- "$@" 2>&1); then
    printf '%s\n' "$out" >&2
    return 1
  fi
  printf '%s\n' "$out" | sed -n -e 's/^tx: /  tx /p' -e 's/^.*Event: /  event /p'
}

read_call() {
  local out
  if ! out=$(retry node dist/src/cli.js invoke "$TOKEN_ALIAS" --network "$NETWORK" --source "$ADMIN_ALIAS" \
    -- "$@" 2>/dev/null); then
    echo "read failed: $*" >&2
    return 1
  fi
  printf '%s\n' "$out" | tail -1 | tr -d '"'
}

echo "== mint: 1000 to admin, 500 to user"
send "$ADMIN_ALIAS" mint --to "$ADMIN" --amount 1000
send "$ADMIN_ALIAS" mint --to "$USER" --amount 500

echo "== approve: admin lets user spend 200 (live until ledger $LIVE_UNTIL)"
send "$ADMIN_ALIAS" approve --from "$ADMIN" --spender "$USER" --amount 200 --live_until_ledger "$LIVE_UNTIL"
echo "  allowance(admin, user) = $(read_call allowance --from "$ADMIN" --spender "$USER")"

echo "== transfer_from: user spends 50 of admin's allowance"
send "$USER_ALIAS" transfer_from --spender "$USER" --from "$ADMIN" --to "$USER" --amount 50
echo "  allowance(admin, user) = $(read_call allowance --from "$ADMIN" --spender "$USER")"

echo "== transfer: 100 admin -> user, and 25 admin -> a muxed (M...) address of user, id 42"
send "$ADMIN_ALIAS" transfer --from "$ADMIN" --to "$USER" --amount 100
MUXED=$(cd demo && node -e "const s=require('@stellar/stellar-sdk'); process.stdout.write(new s.MuxedAccount(new s.Account(process.argv[1],'0'),'42').accountId())" "$USER")
echo "  muxed: $MUXED"
send "$ADMIN_ALIAS" transfer --from "$ADMIN" --to "$MUXED" --amount 25

echo "== burn: 30 from admin"
send "$ADMIN_ALIAS" burn --from "$ADMIN" --amount 30

echo "== an over-allowance transfer_from is rejected (simulation only)"
set +e
OVER=$(node dist/src/cli.js invoke "$TOKEN_ALIAS" --network "$NETWORK" --source "$USER_ALIAS" \
  -- transfer_from --spender "$USER" --from "$ADMIN" --to "$USER" --amount 9999 2>&1)
OVER_RC=$?
set -e
if [ "$OVER_RC" -eq 0 ] || ! grep -q '#3' <<<"$OVER"; then
  echo "unexpected: transfer_from above the allowance was not rejected with #3" >&2
  echo "$OVER" >&2
  exit 1
fi
echo "  rejected with Error(Contract, #3) InsufficientAllowance"

echo ""
echo "final state:"
echo "  decimals = $(read_call decimals)  symbol = $(read_call symbol)"
echo "  balance(admin) = $(read_call balance --id "$ADMIN")"
echo "  balance(user)  = $(read_call balance --id "$USER")"
echo "  allowance(admin, user) = $(read_call allowance --from "$ADMIN" --spender "$USER")"
echo ""
echo "done: the SEP-41 token answered allowance, approve, balance, transfer, transfer_from and burn on testnet"
