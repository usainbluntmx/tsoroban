#!/usr/bin/env bash
# Generates the Rust host tests (src/tests.rs) for every example and runs them with `cargo test`.
# Requires: npm deps installed and a Rust toolchain on PATH (cargo).
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${OUT_DIR:-out}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/tsoroban-target}"

npm run build >/dev/null

for example in counter token escrow registry order vault notes board staking sep41; do
  echo "== $example (rust tests)"
  node dist/src/cli.js test "examples/$example/$example.ts" --out "$OUT"
done

echo "all generated Rust tests passed"
