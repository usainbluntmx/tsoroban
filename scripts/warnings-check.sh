#!/usr/bin/env bash
# Compiles every example's generated Rust with `-D warnings` so the emitted code stays warning-free.
# Requires: npm deps installed, Rust stable with wasm32v1-none, and the stellar CLI on PATH.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT_DIR:-out}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/tsoroban-target}"
STELLAR_VERSION="$(stellar --version | head -1 | awk '{print $2}')"

npm run build >/dev/null

for example in counter token escrow registry order vault notes board staking sep41; do
  echo "== $example (warnings)"
  node dist/src/cli.js build "examples/$example/$example.ts" --out "$OUT" >/dev/null
  (
    cd "$OUT/$example"
    STELLAR_CLI_VERSION="$STELLAR_VERSION" cargo rustc --target wasm32v1-none --lib --release -- -D warnings
  )
done

echo "all generated crates compile without warnings"
