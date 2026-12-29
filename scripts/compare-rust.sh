#!/usr/bin/env bash
# Builds the tsoroban-generated wasm and a hand-written Rust equivalent for the counter and token
# examples, and measures size and host resources for the same call. See docs/comparison.md.
set -euo pipefail
cd "$(dirname "$0")/.."

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/tsoroban-target}"
WASM_DIR="rust-comparison/harness/wasm"
mkdir -p "$WASM_DIR"

echo "== build the tsoroban examples and the hand-written Rust crates"
npm run build >/dev/null
for name in counter token; do
  node dist/src/cli.js build "examples/$name/$name.ts" --out out >/dev/null
  cp "out/$name/$name.wasm" "$WASM_DIR/ts_$name.wasm"
  (cd "rust-comparison/$name" && stellar contract build >/dev/null)
  cp "$CARGO_TARGET_DIR/wasm32v1-none/release/rs_$name.wasm" "$WASM_DIR/rs_$name.wasm"
done

echo "== sizes and source lines"
loc() { grep -cv '^[[:space:]]*$\|^[[:space:]]*//' "$1"; }
for name in counter token; do
  printf '  %-8s wasm  tsoroban %5s B  hand-written %5s B\n' "$name" \
    "$(wc -c < "$WASM_DIR/ts_$name.wasm")" "$(wc -c < "$WASM_DIR/rs_$name.wasm")"
  printf '  %-8s lines tsoroban %5s    hand-written %5s   (non-blank, non-comment)\n' "$name" \
    "$(loc "examples/$name/$name.ts")" "$(loc "rust-comparison/$name/src/lib.rs")"
done

echo "== host resources (soroban-sdk test host, one call per contract)"
(cd rust-comparison/harness && cargo test --release -- --nocapture 2>/dev/null | grep '^RESULT|') \
  | awk -F'|' '{ printf "  %-32s %s %s %s\n", $2, $3, $4, $5 }'
rm -rf rust-comparison/harness/test_snapshots
