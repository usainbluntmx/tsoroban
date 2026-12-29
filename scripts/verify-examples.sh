#!/usr/bin/env bash
# Builds every example contract through `tsoroban build` and checks the artifacts.
# Requires: npm deps installed, Rust stable with wasm32v1-none, and the stellar CLI on PATH.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT_DIR:-out}"
MAX_WASM_BYTES=131072

npm run build >/dev/null
rm -rf "$OUT"

for example in counter token escrow registry order vault notes board staking sep41; do
  echo "== $example"
  node dist/src/cli.js build "examples/$example/$example.ts" --out "$OUT"
  wasm="$OUT/$example/$example.wasm"
  if [ ! -f "$wasm" ]; then
    echo "missing wasm artifact: $wasm" >&2
    exit 1
  fi
  size=$(wc -c < "$wasm")
  if [ "$size" -gt "$MAX_WASM_BYTES" ]; then
    echo "$wasm is $size bytes, over the $MAX_WASM_BYTES byte network limit" >&2
    exit 1
  fi
done

echo "all examples built"
