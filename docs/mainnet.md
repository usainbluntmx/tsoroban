# Before mainnet: checklist and what the tooling does not prove

Everything in this repository — the demo runs, the CI, the hashes in the README table — is on
**Stellar testnet** (Protocol 30, `soroban-sdk` 30.1.0). `--network mainnet` works in the same CLI
flow but spends real XLM, and this project has not exercised it. This page collects the facts that
matter before a mainnet deploy; the details live in [security.md](security.md) and
[limitations.md](limitations.md).

## What the toolchain enforces on mainnet

- `tsoroban deploy --network mainnet` sets the **security gate** (`denyAuthWarnings`): any `TSB100`
  (state changed or funds moved without authorization) or `TSB103` (the contract pays out its own
  funds without a valid voucher) stops the deploy before a wasm is uploaded. `--allow-warnings`
  skips that gate; do not use it without reading every diagnostic.
- The MCP `tsoroban_build` and `tsoroban_deploy` tools deny the same auth warnings by default.
- `--deny-warnings` fails on **any** warning, not only the security ones. Use it in CI and in the
  deploy command you actually run.
- `tsoroban doctor` checks node, cargo, the `wasm32v1-none` target, the Stellar CLI and rustfmt.
- `tsoroban invoke` simulates by default (a read) and only submits with `--send`; the deploy and
  invoke commands take a Stellar CLI **identity alias**, so private keys stay in the CLI keystore
  and never cross the CLI arguments, the MCP protocol or the compiler.
- `tsoroban build` records `.tsoroban-build.json` in the project directory (Rust hash, wasm size and
  hash); a deploy prints `wasm:`, `hash:`, `contract:` and, when the Stellar CLI links the
  transaction, `tx: <hash>`.

## Storage and TTL

The compiler emits `extend_ttl` calls with fixed constants (`DAY_IN_LEDGERS = 17_280`, about five
seconds per ledger):

- **`@instance`** — one ledger entry per contract. 7-day bump, 6-day threshold. Extended at the top
  of every public function that touches instance storage, together with the contract's wasm entry.
  Only a successful call counts: when a call returns `Err` or traps, the host rolls back its writes
  and its TTL extensions.
- **`@persistent`** — durable per-key data. 30-day bump, 29-day threshold. Extended on writes for
  the key written, and on reads only when the entry exists (`if __o.is_some()`; extending a missing
  key traps with `Error(Storage, MissingValue)`). A `Map<Address, T>` entry is extended per key on
  the key read or written, not across the whole map.
- **`@temporary`** — meant to expire. Extended on writes only; reading it does **not** renew it, so
  store an explicit deadline and compare it with `now()` or `ledgerSequence()` when expiry is part
  of the logic.
- TTL constants are emitted only when a generated body references them.

Persistent and instance entries whose TTL runs out are **archived**, not deleted. Since Protocol 23
a call can restore them automatically: simulation adds the archived entries to the transaction's
restore list and they are restored before the contract runs, with the usual fees and rent. A
transaction built without simulation has no restore list and fails on an archived entry;
`RestoreFootprintOp` restores entries on demand. Expired temporary entries are deleted for good.
Plan for that explicitly: keep entries alive from the contract's own write paths, simulate before
sending, and budget the rent as state grows.
A simulation (`tsoroban invoke` without `--send`) shows the resource estimate before a transaction
is sent.

## What the analysis does not prove

`TSB100` and `TSB103` are static, conservative checks over the paths the compiler can see.

- **`TSB100` is about paths, not timing.** An effect that runs before `requireAuth()` on a path that
  later authenticates still warns; a loop the analysis cannot bound is treated conservatively. It
  does not prove business invariants (amounts, prices, deadlines) — those are the contract's and
  the reviewer's job.
- **`TSB103` checks vouchers, not honesty.** It does not compare the amount sent with the amount
  checked (`if (b < x)` then paying `y`); one debit can back several payouts (one debit inside a
  loop that pays once per iteration still passes); it cannot tell an intentional open registry from
  a bug; a `set` with a constant (`this.bal.set(who, 1000000n)`) still counts as a debit; a debit
  after the payout warns even though the transaction is atomic; and it checks the signer's stored
  balance, not the contract's solvency (a method that credits a reward must debit its own pool —
  see `examples/staking`). Writing the old position back after the new one
  (`this.st.set(who, n); this.st.set(who, s)`) passes without a warning.
- `TSB101` (open vouchers) is advisory and does not block the mainnet gate; a `Map` whitelist is
  indistinguishable from a public market and is not covered.
- The compiler is **not formally verified** and has had **no external audit**. Audit the generated
  Rust: it is one small file per contract (about 1–8 KB of wasm in the examples), and the line map links every generated
  statement to its TypeScript source.
- The subset has no private helper methods, no temporary-storage maps, no `?` on `Result` (use
  `unwrapCall` or `switch`), read-only structs, and `Result`/`InvokeError` values cannot be stored
  or returned. Cross-contract errors arrive as numeric contract codes; map them explicitly.
- The language server reports diagnostics only (no completion, hover or packaged extension).

## Checklist before a mainnet deploy

1. **Audit or review the generated Rust by hand** — `tsoroban build <file> --print-rust` or
   `tsoroban fmt <file>` — with the line map; pay attention to every path that moves funds and to
   the limits listed above.
2. **Run the checks:** `npm test` (compiler), `tsoroban test <file>` (generated Rust host tests,
   including missing-auth rejections), `tsoroban build <file> --deny-warnings`.
3. **Prepare a funded identity** in the Stellar CLI (`stellar keys generate ... --network mainnet`
   and fund it with XLM); the alias is all tsoroban needs. Keep secrets out of the repo, CI and
   MCP configuration.
4. **Simulate first:** `tsoroban invoke <id|alias> --network mainnet --source <identity> -- <fn> ...`
   and only then repeat with `--send`.
5. **Verify what was deployed:** keep the `hash:` and `contract:` printed by `tsoroban deploy`;
   check the contract id and the wasm hash on an explorer or Stellar Lab, and record the tx hash.
6. **Check the constructor arguments**, especially the admin address, and decide who custodies
   that key.
7. **Plan TTL and rent** for every storage entry type (see above), including how archived
   persistent entries would be restored after inactivity. The instance and wasm entries are
   extended only by successful calls that touch instance storage; in the token examples only
   `mint`, `decimals`, `name` and `symbol` do, so a token used only through `transfer` for about a
   week needs `stellar contract extend`, even if it is used every day.
8. **Plan upgrades.** The subset has no `update_current_contract_wasm` builtin: a new compiler
   version means a new wasm and a new contract. A separate wrapper contract cannot upgrade it,
   because that host function only replaces the wasm of the contract that calls it. Decide the
   migration path (new contract id plus state copy, or an audited upgrade function added by hand
   to the generated Rust) before launch.
9. **Watch limits and events** after launch: fees are per instructions, memory and entries; a
   method that is near the per-invocation limits on testnet will not have more room on mainnet.

This page is a checklist, not a promise that the compiler is safe for value-bearing contracts on
mainnet. Treat a mainnet deploy as a decision that needs the audit above.
