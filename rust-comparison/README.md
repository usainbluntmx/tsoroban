# Hand-written Rust equivalents (comparison)

These crates are the hand-written counterparts of two tsoroban examples, used by
[`docs/comparison.md`](../docs/comparison.md):

- `counter/` — the same interface as `examples/counter/counter.ts`
- `token/` — the same interface as `examples/token/token.ts` (admin, balances, `Mint`/`Transfer`
  events, `InvalidAmount`/`InsufficientBalance`)
- `harness/` — imports the four wasm files with `contractimport!` and prints the host resources of
  one call, measured with `env.cost_estimate().resources()`. `tests/ttl.rs` checks the TTL rules
  in [`docs/mainnet.md`](../docs/mainnet.md): a successful `mint` bumps the instance to 7 days, an
  `Err` rolls that bump back, and a `transfer` leaves the instance TTL counting down.

From the repository root:

```bash
bash scripts/compare-rust.sh
```

The script builds both versions with the same toolchain (`soroban-sdk =30.1.0`, Rust 1.101.0,
`opt-level = "z"`, LTO, `wasm32v1-none`), copies the wasm files into `harness/wasm/` (not
committed) and runs the harness tests.
