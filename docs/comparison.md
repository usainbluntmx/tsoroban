# tsoroban vs hand-written Rust: two examples, side by side

The fair question about a compiler is what it costs. This page compares the tsoroban example with
a hand-written `soroban-sdk` contract that implements the same interface, compiled with the same
toolchain and profile. Reproduce it with `bash scripts/compare-rust.sh` (needs the toolchain the
demos need; about 15 s with a warm cargo cache).

Compared: `examples/counter/counter.ts` and `examples/token/token.ts` against
`rust-comparison/counter/src/lib.rs` and `rust-comparison/token/src/lib.rs`. Both hand-written
contracts were written for this comparison to the same behaviour (same storage keys, TTL
extensions, events and error codes) and live in the repository so they can be audited.

## Source and wasm size

| Contract | tsoroban TS lines | hand-written Rust lines | tsoroban wasm | hand-written wasm |
|---|---|---|---|---|
| counter | 13 | 30 | 974 B | 974 B |
| token | 49 | 101 | 3,254 B | 3,053 B |

Lines are non-blank, non-comment source lines; the hand-written Rust is rustfmt-formatted, one
parameter or item per line, so the line figures measure verbosity rather than effort alone.

## Host resources for one call

Measured on the `soroban-sdk` test host (`env.cost_estimate().resources()`, one top-level call on a
fresh contract) by `rust-comparison/harness/tests/resources.rs`, which imports the four wasm files
with `contractimport!`.

| Call | instructions (tsoroban) | instructions (hand-written) | mem bytes (tsoroban) | mem bytes (hand-written) | write entries |
|---|---|---|---|---|---|
| `counter.increment` | 269,156 | 269,156 | 1,199,899 | 1,199,899 | 1 |
| `token.transfer` (100 units) | 441,016 | 438,427 | 1,218,324 | 1,218,299 | 3 |

The token call is within **0.6%** of the hand-written contract in instructions (+2,589) and 25 bytes
of memory; its wasm is **201 B larger (6.6%)**. The counter produces the same wasm size and the
same instruction count. The generated token repeats the storage-key construction and the entry
existence check in each read-modify-write, which is where the difference comes from.

## What this does not say

- It is a microbenchmark of two contracts on the SDK's test host, not a fee quote: the host
  estimate does not include transaction-size or network costs. Use a testnet simulation
  (`tsoroban invoke` without `--send`) before budgeting a real deployment.
- The full SEP-41 token (`examples/sep41/sep41.ts`, ten methods, 7.8 KB of wasm) has no
  hand-written counterpart in this repository; a hand-written SEP-41 token is a much larger piece
  of work than these two examples.
- The compiler emits the same Rust vocabulary a person would write (no runtime, no hidden
  storage layer); the comparison is about wasm size and the cost of the emitted shape, not about
  which codebase is easier to maintain — the emitted Rust is tracked in golden files and can be
  audited with the line map that ties every statement to its TypeScript line.

## Files

- `rust-comparison/counter/`, `rust-comparison/token/` — hand-written Rust contracts
- `rust-comparison/harness/` — the measurement test (`cargo test --release -- --nocapture`)
- `scripts/compare-rust.sh` — builds both sides, copies the wasm files into `harness/wasm/`
  (git-ignored), prints sizes, line counts and resource lines
