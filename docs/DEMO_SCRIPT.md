# Demo script — 3 minutes

For the Stellar Hacks: Full Orbit submission video. Record the terminal at a large font size and
keep the browser on the GitHub repository in a second tab.

## Before recording (setup, not recorded)

```bash
cd tsoroban
npm ci && npm test
bash scripts/deploy-examples.sh        # counter, token, escrow -> printed contract ids
# open one escrow for the demo (use the escrow id printed above)
```

Make sure a funded open escrow exists and its id is the demo default (`ESCROW_ID` in
`demo/index.ts`, or export `ESCROW_ID`). Reset the terminal scrollback.

## Shot list

| Time | On screen | What you say |
|---|---|---|
| 0:00–0:15 | `examples/token/token.ts` in the editor | "Soroban contracts are Rust only. TypeScript is the largest developer pool, and the language AI agents write best. tsoroban compiles a typed TypeScript subset into auditable Rust — the deployed contract is a normal soroban-sdk contract." |
| 0:15–0:40 | The same file, point at `@contract`, `@persistent`, `requireAuth`, `throw`, `emit` | "One file, one contract: explicit types, explicit auth, explicit storage. No floating point, no hidden runtime." |
| 0:40–1:05 | Terminal: `node dist/src/cli.js check examples/token/token.ts` then `build examples/token/token.ts --out out --print-rust` | "check validates and reports TSB diagnostics. build emits Rust and runs the official Stellar toolchain: rustc, soroban-sdk 30.1.0, wasm32v1-none." |
| 1:05–1:30 | `out/token/src/lib.rs` open, `line-map.json` | "This is the generated contract. Same spec, same authorization tree, same TTL rules — a Soroban contract a Rust reviewer can audit line by line. Every line maps back to the TypeScript source." |
| 1:30–2:00 | Terminal: `bash scripts/deploy-examples.sh` or the deploy command | "tsoroban deploy compiles, deploys to testnet and prints the contract id. The wasm hash on chain matches the local artifact; the Rust wasm sizes are 974 bytes for the counter, 3.2 KB for the token, 3.9 KB for the escrow." |
| 2:00–2:35 | `npm run demo` (the GIF in the README shows the same output) | "Now the consumer side: typed bindings generated from the contract spec. The demo reads balances, calls escrow.release with the buyer's signature, and the 250,000 tokens move from the escrow to the seller on chain." |
| 2:35–3:00 | GitHub repo (README) | "Everything is public: compiler, examples, 190+ tests, CI that builds all examples with the Stellar CLI. Deployed contracts and hashes are in the README. Next: structs, cross-contract clients and an MCP skill so agents can write, check and deploy Stellar contracts in TypeScript." |

## Commands that appear on screen

```bash
node dist/src/cli.js check examples/token/token.ts
node dist/src/cli.js build examples/token/token.ts --out out --print-rust
node dist/src/cli.js deploy examples/token/token.ts --out out --network testnet \
  --source dev --alias my-token -- --admin G... --decimals 7 --name "Demo" --symbol DMO
npm run demo
```

## Rules

- Never show a secret key or a seed phrase on screen. `npm run demo` reads the key from the local
  Stellar CLI keystore and never prints it.
- Show real output only: run every command live or use the recorded transcript.
- Keep the explorer closed unless you have the exact contract id at hand.
