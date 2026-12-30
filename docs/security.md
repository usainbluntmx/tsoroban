# Security model

What `tsoroban` guarantees, what it deliberately leaves to `soroban-sdk` and the Stellar network,
and what a reviewer still has to check. Read this before deploying, especially on mainnet.

## What tsoroban changes (and what it does not)

- The compiler only translates a typed TypeScript subset into Rust source. It adds **no runtime**,
  no host functions and no custom prelude: the wasm is built by `rustc` + `soroban-sdk 30.1.0` with
  the official `stellar contract build` flow, for `wasm32v1-none`.
- The deployed contract is a regular Soroban contract: the spec, exported functions, storage keys,
  authorization tree, events and TTL rules are those of the generated Rust. A wallet or another
  contract cannot tell it was compiled from TypeScript.
- The TypeScript source is plain TypeScript; tsoroban's own validator enforces the subset rules
  (`TSB###` diagnostics). Do not rely on `tsc` alone to accept a contract, and do not rely on
  tsoroban's acceptance as a substitute for reviewing the generated Rust.

## Generated contract properties

- **No floating point, no dynamic allocation surprises.** The subset has only integers
  (`u32`, `u64`, `i64`, `i128`), `bool`, `Address`, `Symbol`, `string`, `Vec`, `Map` and
  contract types. The generated crate is `#![no_std]`.
- **Overflow is a trap, not a wrap.** Generated `Cargo.toml` keeps
  `overflow-checks = true` in the release profile: arithmetic that leaves the range traps and
  reverts the invocation deterministically (same as the network expects). The emitted crate
  allows rustc's `arithmetic_overflow` and `unconditional_panic` lints so constant-folded
  underflow or `% 0` compiles and traps at runtime (checked by the differential fuzzer) instead
  of failing the Rust build.
- **Authorization is explicit.** tsoroban never inserts `require_auth()`. A method authenticates
  exactly the addresses it calls `who.requireAuth()` on. `TSB100` is path-sensitive: it warns when
  any path that completes normally (an early `return` or the end of the method) reaches a state
  write, `Map.set`/`Vec` push, `tokenTransfer`, client call or `tryCall` without `requireAuth()`
  having run on that path. A `throw` path does not count (it reverts), and an early return without
  effects is fine. `@view` promises read-only **local** behavior: it does not write this contract's
  state and never calls `tokenTransfer` (`TSB028` otherwise). It does **not** mean "free of external
  effects": client calls are allowed and the callee may still change its own state, so `@view`
  guarantees this contract's storage and funds only. `@public` silences TSB100 for intentionally open methods, **except** that moving
  the contract's own funds (`tokenTransfer` from `contractAddress()`) always warns, and it never
  silences TSB103. Remember that
  a callee's `require_auth()` still applies to any nested call you make.
- **TSB101 is advisory; TSB103 blocks.** When a method authorizes an `Address` parameter without a
  real guard comparison against state and writes a scalar state field (and does not also write a
  `Map` keyed by that address), `TSB101` warns that the caller can pass their own address. The
  guard may compare with state directly or through a local alias and must reject on mismatch (`if
  (who != this.owner) throw ...`) or wrap the write in the positive branch; a comparison whose
  branch does nothing is ignored. It is heuristic: it can still miss patterns and it can be
  silenced with `@public`; it never blocks mainnet or the MCP gate.
  **TSB103 is the payout gate.** It lives in the path-sensitive flow analysis (`analyzeMethodFlow`)
  and asks the inverse question: when the contract's own funds leave (`tokenTransfer` with
  `contractAddress()` or an unknown-origin source; a non-view `@client` call whose payer argument
  — 0 for `transfer`/`burn`/`approve`, 1 for `transfer_from`/`burn_from` — may be ours, or with
  `contractAddress()` in its first argument), did any address stored in the contract vouch for
  that payout on this path? A path is vouched when a stored address signed and the method did not
  overwrite the field first (`this.owner.requireAuth()`), when the signer was compared with a
  state address and rejected on mismatch on that path (`if (who != this.owner) throw ...`), when
  the signer has a stored balance that is checked and then debited on the same path for the same
  address before the payout (`get(...) ?? 0` compared with the amount, then `Map.set(who, ...)`
  with the signer or an alias of it; the debit is tracked per path as a `debit:map=key` fact,
  so a debit inside one branch, on another key or after the transfer does not count), or when the
  signer is in a state `Map` whitelist checked on the path (`has` or `get(...) ?? false`).
  A balance kept inside a struct (`Map<Address, Stake>` with an `i128`/`u128` amount field) is
  tracked per amount field: the same check-and-debit rule applies, `Map.has` on that map does not
  vouch, and writing the balance plus anything (directly or through a local) is not a debit. Paths
  are merged by intersection of the facts they proved, so a voucher that only holds on one branch
  does not count (`if (flag) { owner.requireAuth(); } else { who.requireAuth(); }` warns). Signers
  reached through parameters, struct fields, `Vec` elements, `switch` bindings or locals that
  alias them are tracked as the same name; locals that hold `contractAddress()` lose the mark
  when reassigned to something else, and a local `Vec` read from state loses the state mark when
  `push`/`set` stores a value that does not come from state. Vacuous balance checks do not vouch:
  `Map.has` on a numeric `Map` (it only says the address has an entry), `balance >= 0`,
  `balance >= -x`, and writing the balance back unchanged or increased are not debits; comparing
  with a remainder (`r = b - x; if (r < 0) throw`) is the same check as `b >= x`. A comparison
  stored in a boolean local (`ok = who == this.owner; if (!ok) throw`) and a whitelist search loop
  (`for (a of this.list) if (a == who) ok = true`) also vouch. `TSB103` is not silenced by
  `@public`, ships in the same security gate as `TSB100` (`denyAuthWarnings`: mainnet deploys and
  the MCP tools refuse it), and a single method can opt out with `// @allow TSB103: reason` on
  the line immediately above it. Any new warning must be classified explicitly in `build.ts`
  (`denyAuthWarnings` vs `denyWarnings`).
- **TSB101 also warns about open vouchers.** If a method lets any caller overwrite a state field
  that another method trusts to authorize a payout — for example
  `@public setOwner(o) { o.requireAuth(); this.owner = o; }` next to a payout that calls
  `this.owner.requireAuth()` — the overwriting method gets an advisory `TSB101` even when it is
  `@public`: `'g' lets any caller overwrite 'this.owner', and 'f' pays the contract's own funds
  trusting it`. The method named as the payer is one that authorizes the field or passes it to a
  call; a method that only compares against the field is named only when no stronger witness
  exists. The check follows copies: in a two-step owner transfer (`this.pend = o` then
  `this.owner = this.pend`) it reports whoever can write `this.pend`, so a proposal that skips
  `this.owner.requireAuth()` is flagged. It does not cover a `Map` whitelist field (an open
  registry is indistinguishable from a public market) and does not block mainnet; opt out with
  `// @allow TSB101: reason`.
- **Limits of the payout analysis.** It does not compare the amount sent with the amount checked
  (`if (b < x)` then paying `y`), it does not count how many payouts run after a single debit (one
  debit inside a loop that pays once per iteration still passes), and it cannot tell an
  intentional open registry (`Map<Address, bool>` that any caller may add itself to) from a bug:
  a `@public register()` that writes the caller into a whitelist used by a payout behaves like
  `setOwner`. The written value is not related to the balance read either: a `set` with a constant
  (`this.bal.set(who, 1000000n)`) still counts as a debit, so the amount is only as honest as the
  check next to it. The credit of a balance-plus-payment local follows copies, sums, subtracting a
  constant, multiplying a credited local by an integer constant of at least one and dividing it by
  one; it does not follow a credited expression wrapped in another operation (`(nb + 0n) * 2n`,
  `nb * 3n + 1n` pass without a warning), division by more than one, multiplication by zero or by a
  non-constant, or a value returned by a call. A debit that runs after the payout warns even though
  the transaction is atomic (move the debit before the transfer, or opt out with
  `// @allow TSB103: reason`). And the
  analysis checks the signer's stored balance, not the contract's solvency: a method that credits
  a reward into a stored position must debit a reward pool of its own (see `examples/staking`:
  `fundRewards` fills `this.rewards` and `claim` refuses with `RewardsExhausted`), or the first
  stakers can withdraw what the others deposited. One quirky shape is a known limit: writing the
  old position back after the new one (`this.st.set(who, n); this.st.set(who, s)`) passes
  without a warning. Review those flows by hand.
- **TSB100 covers paths, not timing.** An effect that runs before `requireAuth()` on a path that
  later authenticates still warns, but `require_auth()` failing reverts the whole invocation; the
  warning is about mistakes (an early `return` that skips auth, or auth after the effect) and is
  conservative around loops. The `contractAddress()` provenance of locals is also path-sensitive:
  after an `if`/`switch` or loop the analysis keeps every state reachable on any path, so a branch
  that clears (or sets) the mark still warns in `@public` methods. Addresses with unknown origin
  (state fields, struct fields, Vec elements, call results) count as own-funds candidates; this
  is intentionally conservative, so a local reloaded from a state field that can never hold the
  contract address still warns (there is no opt-out annotation). Address parameters and `for...of`
  bindings over `Vec<Address>` are also unknown origins because a caller can pass
  `contractAddress()`; values bound from a `switch` payload are also unknown origins, and a
  `@client` call carrying `contractAddress()` inside a struct/Vec literal (or a local holding one)
  counts as own funds. Guard with `if (from == contractAddress()) ...` / `if (from !=
  contractAddress()) { ... }` (both directions and `continue` branches are recognized) or require
  authorization. A local alias of a guarded local (`const alias = from;`) keeps its unknown
  provenance, so using the alias after guarding `from` still warns; that false positive is
  accepted (it is never a missing warning). The state merge keeps at most two states per point
  so the analysis stays linear.
- **Storage is explicit and bounded by construction.** State lives in one instance `DataKey`
  variant per field or one persistent entry per key for `Map<K, V>`. There is no hidden storage.
  Numeric and `bool` reads default to `0`/`false` when unset, `Vec` reads default to an empty
  vector, and `Map` values go through `?? default`; `string`, `Symbol`, struct and enum state
  reads use `.unwrap()` and trap when unset (the constructor must assign them). Persistent reads
  extend the TTL only
  when the entry exists (an unguarded `extend_ttl` on a missing entry traps), and writes extend it
  right after `set`. Instance storage is extended at the top of every method that touches an
  instance field. TTL constants: 30 days for persistent entries, 7 days for instance. Temporary
  entries are extended only by writes, never by reads, so reading a `@temporary` value cannot keep
  expiring data alive. TTL constants are emitted only when a generated body actually uses them.
- **Events** are `#[contractevent]` structs with their declared fields; no secrets or extra data
  are added.
- **Errors are stable codes.** `@error enum Error` becomes `#[contracterror] #[repr(u32)]` with the
  exact numeric values written in TypeScript; `throw Error.X` returns `Err(ContractError::X)`.
- **Cross-contract calls.** `@client interface` methods compile to `env.invoke_contract`, which
  traps when the callee fails or traps. `tryCall` uses `try_invoke_contract` and surfaces
  `Result<T>` with `InvokeError::Contract(code)` (the callee's error code) or `InvokeError::Abort`
  (trap / host failure); `unwrapCall` re-throws a chosen error variant. A callee's error value is
  never swallowed silently unless the contract explicitly ignores it (§ `_` bindings).
- **Committed source of truth.** The emitted Rust is deterministic and pinned by golden files in
  `tests/expected/*.rs`; each generated line is tagged `// L<n>` referencing the TypeScript line
  (`line-map.json`). Reviewers can diff the Rust against the golden output and the TS source.

## Toolchain and supply chain

- **Pinned contract SDK.** Generated projects require `soroban-sdk = "=30.1.0"` and target
  `wasm32v1-none` (a `rust-toolchain.toml` pins Rust 1.101.0 and the target, and a `Cargo.lock`
  pinned to the verified dependency versions is written into every generated crate). The SDK build
  script itself refuses to build without a Stellar CLI v30.0.0+ (`STELLAR_CLI_VERSION`).
- **Deployment tooling.** `tsoroban deploy` shells out to `stellar contract deploy`; the contract
  id is parsed from its output. `stellar contract info hash` is used to compare the on-chain wasm
  hash with the local sha256 (done for every deployment in the README).
- **Compiler dependencies.** The npm package depends on `typescript` (parser API only),
  `@modelcontextprotocol/sdk` and `zod` (MCP server); the lockfile is committed and CI runs
  `npm ci`. Generated crates have exactly one dependency (`soroban-sdk`).
- **Determinism.** Emission is a pure function of the validated IR (no timestamps, no maps
  iteration order), so the same source produces byte-identical Rust and, with the pinned toolchain,
  the same wasm. Every example's wasm hash is recorded in the README next to its contract id.

## Keys, identities and networks

- **No secrets in the repository.** `gitleaks detect --redact` runs before every commit; the demo
  reads keys from the Stellar CLI keystore or `DEMO_SECRET` (never printed).
- **Identities, not secrets, at the boundary.** `tsoroban deploy`, the MCP `tsoroban_deploy` and
  `tsoroban_invoke` tools take a Stellar CLI **identity alias** (`dev`, `alice`); private keys never
  cross the CLI arguments, the MCP protocol or the compiler.
- **Testnet by default.** The documentation, demos and CI use testnet. `--network mainnet` is
  possible with the same flow but spends real XLM and requires an explicit decision by the operator.
  Verify the contract id and the wasm hash on an explorer before sharing it. The pre-mainnet
  checklist is [mainnet.md](mainnet.md).
- **Anyone with an MCP client can act with the aliases you configured.** Treat the MCP/LSP servers
  as local developer tools; restrict which identities exist in the keystore of a machine that runs
  agents, and review agent-initiated `deploy`/`invoke` calls.

## Verification you can re-run

| Check | Command |
|---|---|
| Subset + typing diagnostics | `npm test` (705 tests, no network) |
| Golden Rust output + line map | `npm test` (`tests/expected/*.rs`) |
| Examples compile with the official toolchain | `bash scripts/verify-examples.sh` |
| Generated Rust compiles with **zero warnings** (`-D warnings`) | `bash scripts/warnings-check.sh` |
| Generated Rust host tests (`cargo test`, 188 tests incl. missing-auth rejections and deterministic error/value assertions for default and generated argument cases) | `bash scripts/rust-tests.sh` |
| The SEP-41 example answers `soroban-sdk`'s `TokenClient` (ten methods, events, expired and missing allowances, overspending, wrong signer) | `node scripts/sep41-check.mjs` |
| Crash resistance of the front end | `npm test` (`tests/robustness.test.ts`, seeded fuzz) |
| Semantics match a JS reference model on random contracts | `node scripts/differential-fuzz.mjs` (CI, 240 functions / 720 host calls across u32, i64, i128 and Address contracts: 259 traps + 461 values, 0 differences; seed configurable) |
| Compile property: accepted corpus compiles | `node scripts/property-check.mjs` (CI, 20 contracts incl. `vec-empty-isempty`, `fallback-laziness`, `chained-nullish`, `vault-withdraw` and a `language-surface` contract using every documented method) |
| Literal state writes and Vec get ?? roundtrip on the host | `node scripts/literal-state-check.mjs` (CI) |
| Static behavior expectations are conservative | `npm test` (`tests/review-round7.test.ts`, `tests/review-round10.test.ts`) and `node scripts/behavior-fixtures-check.mjs` (CI, 12 host-abort/growing-loop/V5 fixtures) |
| `??` fallback only runs when the value is missing | `npm test` (`tests/review-round10.test.ts`) and the differential fuzzer (non-leaf `??` fallbacks) |
| Own funds paid without a stored voucher (TSB103) block the gate | `npm test` (`tests/review-round10.test.ts`, `tests/review-round12.test.ts`: 19 drain variants must warn, 8 legitimate payouts must stay clean, the vault withdraw passes the mainnet gate; `tests/review-round13.test.ts`: balance vouchers need a same-path debit for the signer before the payout; `tests/review-round15.test.ts`: struct-field balances, two-step owner transfers, credit via a local, the negated boolean flag and the TSB103 message order) |
| A per-method `// @allow TSB103: reason` opts one method out | `npm test` (`tests/review-round12.test.ts`, `tests/review-round14.test.ts`: the reason is required and an invalid or unused `@allow` gets TSB102) |
| Generated auth tests catch removed auth | `node scripts/auth-mutation-check.mjs` (CI: strips `require_auth()` on a throwing and a no-throw contract, test must fail) |
| On-chain hash == local sha256 | `stellar contract info hash --contract-id <id> --network testnet` |
| Secrets scan | `gitleaks detect --no-banner --redact` |

## Known limits and residual risk

- tsoroban is **not formally verified**; the compiler itself is the trusted component. Bugs in the
  emitter would be bugs in the deployed contract, so audit the generated Rust (it is small: 1–6
  KB of wasm, one file of Rust per contract) before mainnet use.
- The compiler rejects TypeScript files with syntax errors (`TSB025`), Rust keywords, names
  starting with `__` (the compiler's temporary names), `None`/`Some`/`Ok`/`Err`, names equal to
  the contract or to a declared type, SDK type names (`String`, `Symbol`, `Address`, `Vec`,
  `TokenClient`, `IntoVal`, `Val`) or colliding generated names (`TSB026`), integer literals
  outside the target range with the unary sign applied (`TSB003`; `i64::MIN` and `i128::MIN` are
  accepted), and invalid `Symbol` literals (`TSB027`), and it never silently drops a statement
  (`switch` case blocks are unwrapped; bare blocks are `TSB001`). Locals are block-scoped: a
  block-local cannot be used after its block, sibling blocks may reuse a name and the emitter
  gives each declaration a distinct Rust name (`q`, `q_2`). Structs derive
  `Clone, Debug, Eq, PartialEq` so they can live in unions and events.
- The generated Rust carries three documented crate-level `allow`s that exist only because
  TypeScript identifiers and locals do not follow Rust naming/lint conventions:
  `non_snake_case`, `unused_assignments` and `unused_variables`; nothing else is suppressed, and
  the examples compile with `-D warnings`.
- `InvokeError::Contract(code)` exposes the callee's numeric error code; it does not know the
  callee's error enum type. Map codes explicitly, as `examples/notes` does.
- LSP and MCP servers run locally over stdio and do not authenticate clients.
- Mainnet has not been exercised by the project's own deployments; all hashes in the README are
  from Stellar testnet (Protocol 30).
