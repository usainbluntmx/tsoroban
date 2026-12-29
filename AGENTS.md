# AGENTS.md

Short instructions for AI agents (and judges) working in this repository.

## What this is

`tsoroban` compiles a typed subset of TypeScript into Rust for Stellar Soroban contracts, then
builds the wasm with the official Stellar toolchain. The deployed contract is a normal
`soroban-sdk 30.1.0` contract compiled for `wasm32v1-none`.

- Language reference: [`docs/language.md`](docs/language.md)
- Security model (trust boundaries, storage/auth/TTL, keys, residual risk): [`docs/security.md`](docs/security.md)
- Performance notes (measured optimizations, declined CSE with data): [`docs/performance.md`](docs/performance.md)
- Pre-mainnet checklist (TTL per entry type, the `--deny-warnings` gate, what the analysis does not prove): [`docs/mainnet.md`](docs/mainnet.md)
- Generated wasm vs hand-written Rust (sizes, host resources, how to reproduce): [`docs/comparison.md`](docs/comparison.md)
- Language reference and diagnostics list (`TSB001`-`TSB028` + `TSB100`-`TSB103`): [`docs/language.md`](docs/language.md)
- Public README (what, who for, how to run): [`README.md`](README.md)

## How to run

Requirements: Node >= 22.12, Rust stable with the `wasm32v1-none` target, Stellar CLI 30.x on `PATH`
(`rustfmt` only for `tsoroban fmt`). `node dist/src/cli.js doctor` checks the toolchain.

```bash
npm ci
npm test                         # tsc + node:test, 705 tests, no network needed
node dist/src/cli.js check examples/token/token.ts
node dist/src/cli.js build examples/token/token.ts --out out
node dist/src/cli.js test examples/registry/registry.ts
node dist/src/cli.js init my-notes --out /tmp     # scaffold (basic | token | sep41)
node dist/src/cli.js invoke <id|alias> --network testnet --source dev -- <fn> [--arg value ...]   # simulated read; add --send before '--' to submit
node dist/src/cli.js doctor                      # toolchain report (--json for machines)
node dist/src/cli.js explain TSB003              # diagnostic help
node dist/src/cli.js fmt examples/counter/counter.ts   # emitted Rust via rustfmt
node dist/src/cli.js lsp                        # stdio LSP server (editor diagnostics)
bash scripts/verify-examples.sh  # builds the ten examples with stellar contract build
bash scripts/warnings-check.sh   # cargo rustc -D warnings on every generated crate (must be clean)
bash scripts/rust-tests.sh       # generates and runs the Rust host tests (cargo test)
node scripts/sep41-check.mjs     # calls the SEP-41 example through soroban-sdk's TokenClient (cargo test)
bash scripts/demo-fresh.sh       # self-contained: own keys, deploys, funds, releases (~40 s)
bash scripts/demo-sep41.sh       # SEP-41 token end to end: init template, deploy, mint, approve, transfer_from, muxed, burn
bash scripts/compare-rust.sh     # generated wasm vs hand-written Rust: sizes, lines and host resources
```

`bash scripts/demo-fresh.sh` is the one command that demonstrates everything. `npm run demo` also
works: it releases the open escrow listed in the README if the local `dev` identity exists, and
otherwise falls back to read-only balances. `npm run demo -- --read-only` never sends.
`bash scripts/demo-sep41.sh` is the same idea for the complete SEP-41 token (`docs/DEMO_SEP41.md`).

Environment variables are optional and documented in the README (`TOKEN_ID`, `ESCROW_ID`,
`DEMO_SELLER`, `DEMO_SOURCE`, `DEMO_SECRET`, `RPC_URL`, `CARGO_TARGET_DIR`).

## Agent interface

- MCP server over stdio: `tsoroban mcp` or the `tsoroban-mcp` bin. Tools: `tsoroban_language`,
  `tsoroban_examples`, `tsoroban_explain`, `tsoroban_check`, `tsoroban_build`, `tsoroban_test`,
  `tsoroban_deploy`, `tsoroban_invoke`. An LSP server over stdio (`tsoroban lsp` / `tsoroban-lsp`
  bin, `src/lsp/server.ts`) publishes the same diagnostics for editors.
  Handlers live in `src/mcp/tools.ts` (pure, unit tested) and `src/mcp/server.ts` (registration).
- Skill: `skills/tsoroban/SKILL.md` (workflow + language cheat sheet). Repository index: `llms.txt`.
- stdout is the MCP protocol: never `console.log` in `src/mcp/*`; write diagnostics to stderr.
- MCP deploy/invoke take a Stellar CLI identity alias, never a secret; tests inject a fake runner.

## Rules for agents working here

- Do not put secrets, seed phrases or secret keys in the repository or in command lines. The demo
  reads keys from the Stellar CLI keystore (`~/.config/stellar/identity/*.toml`) or `DEMO_SECRET`.
- `src/compiler/ir.ts` is the boundary: the emitter reads the IR, never the TypeScript AST.
- Diagnostics are part of the contract: codes `TSB001`–`TSB024` and `TSB100` have tests across
  `tests/*.test.ts`; do not reuse a code for a different meaning.
- Golden Rust output lives in `tests/expected/*.rs`; after an intentional emitter change, regenerate
  it with `node -e` or by running the tests and updating the four files deliberately.
- New language features need: parser support, validator rules with a stable code, IR, emitter,
  at least one positive and one negative test, and an example that builds.
- Struct literals carry their resolved type on the AST node (`ObjectExpr.structName`, set by the
  validator, read by the emitter). Enum variant references carry `PropAccess.enumOf`. Keep that
  boundary: the emitter never re-infers types.
- `CallExpr.muxedPart` marks `to.address()` / `to.id()` on a `MuxedAddress` parameter and
  `ObjectExpr.props[].wrapSome` a present value of an optional event field; both are set by the
  validator. The authorization analysis treats `to.address()` as `to` itself (`muxedSource`).
- `tests/host/sep41.rs` holds the hand-written host tests that `scripts/sep41-check.mjs` appends to
  the generated tests of `examples/sep41`. Change the example and those tests together.
- Cross-contract clients: `src/compiler/emit-rust.ts` emits one `NameClient` struct per
  `@client interface` and tracks client handles per function (`clientHandles` set) to emit method
  calls on them; client handles are excluded from the clone pass. Client types are locals only and
  the validator enforces it with `TSB019`.
- Generated Rust tests live in `src/compiler/emit-tests.ts`; `tests/expected/registry-tests.rs` is
  their golden file. The module must only use `try_*` client variants (never `.unwrap()` on an
  invocation) and stays behind `#[cfg(test)]` so the wasm and the golden `*.rs` files are untouched.
- Loop emission: a `for` becomes a labelled `loop` + a labelled step block so `continue` reaches the
  update; `for...of` becomes `'tsoroban_for_N: for [mut] name in (vec).iter() { ... }` with the loop
  variable tracked for the clone pass (`ForOfStmt.elementType` set by the validator) and `mut`
  only when the body reassigns it; `emitStmt` uses an internal loop stack (`while`/`for...of` keep
  plain `break`/`continue`, `for` uses its labels).
- `Vec<T>`: array literals emit `soroban_sdk::vec![&env, ...]`; state `push`/`set` emit a
  read-modify-write block; a local Vec used as receiver is emitted by name, never as a clone
  (mutating a clone would lose the change); `UseTracker` marks `push`/`set` receivers as `mut`.
- `tryCall(handle.method(...))` has type `Result<T>` (`T` = the client method's return type,
  `void` allowed); only `Result`/`InvokeError` locals are allowed, initialized by `tryCall`
  (`TSB023`). The client emits `try_<method>(...) -> Result<T, soroban_sdk::InvokeError>` via
  `try_invoke_contract::<T, soroban_sdk::InvokeError>`; `switch` over `Result` emits `match res { Ok(..)
  => .., Err(err) => match err { soroban_sdk::InvokeError::Contract(code) => .., ..::Abort => .. } }`;
  `Result<void>` uses `Ok(_)`. `switch` bindings may be `_` to ignore a payload.
- `unwrapCall(res, Error.X)` emits `match res { Ok(value) => value, Err(_) => return Err(ContractError::X) }`
  (`Ok(_) => ()` for `Result<void>`); the validator marks the call `throwsError`, and
  `ir.ts`'s `containsThrow` walks expressions so the method returns `Result` even without a
  literal `throw`.
- `@union interface` parses into a user enum with payloads. Soroban `#[contracttype]` rejects
  named-field variants, so the emitter writes **tuple** variants (`Rename(String)`) and `switch`
  patterns bind positionally (`Command::Rename(name)`); keep the field order from the TS
  signature. `switch` is a match: no fallthrough, bindings scoped to the case, `default` last and
  unique, `break` directly in a case is `TSB020`. `SwitchStmt.exhaustive` is the validator's flag
  for `alwaysReturns`.
- Diagnostics catalog: `src/compiler/explain.ts` must keep one entry per `TSB###` code (a test
  asserts every catalogued code is documented); when a code gains a new meaning, update its entry
  and `docs/language.md`.
- Ergonomics modules are pure where possible: `initProject` (fs), `diagnose(nodeVersion, runner)`
  and `formatContract(source, file, { runner })` take injectable runners so tests do not depend on
  the machine; templates live in `src/compiler/init.ts` and must pass `check` (tested).
- `docs/demo.mp4` is generated by `scripts/render-demo-video.py` from the numbers in its
  `SECTIONS` table (the README deployment table is the source of truth); the narration clips are
  not in the repo. Section 5 (`clip`) plays `docs/demo-site.mp4`, recorded from the live site by
  `scripts/record-demo-site.py` and timed against `vo5.ogg`. `docs/DEMO_SCRIPT.md` documents every
  section.
- Emitter formatting is precedence driven (`precedenceOf`, `BINARY_PRECEDENCE`): parentheses are
  added only when a child binds weaker than its parent (right children at equal precedence are
  wrapped too). Conditions and `return` values are never wrapped; block expressions
  (`emitStateRead`, `emitMapGet`, `emitStateVecCall`, Map.set) are emitted bare and wrapped with
  `asReceiver()` only when used as a receiver, or by precedence when they are operands.
- Cloning: `UseTracker.take()` clones when the local has another pending use; borrowed positions
  (`emitBorrowed`, `borrowRoot`) call `UseTracker.borrow()` instead. **Every ident occurrence that
  `countExpr` counts must be consumed exactly once by `take()` or `borrow()`**, or a later move
  can compile against a moved value (or over-clone). `isCopy` is `u32/u64/i64/i128/bool` only —
  `Symbol` is `Clone` in soroban-sdk. Struct field reads borrow the base place and clone the field
  only when `PropAccess.fieldType` is not Copy (set by the validator).
- Loop labels: `for` gets a label only if its body uses `break` on that loop (`loopControl`), and
  its step block only if it uses `continue`; `while`/`for...of` use plain `break`/`continue`.
- The generated crate has exactly three `#![allow(...)]` lines (non_snake_case,
  unused_assignments, unused_variables); do not add more — fix the emission instead, and keep
  `scripts/warnings-check.sh` green.
- Vec method receivers must be annotated with `rustName` in the validator (`receiver.kind ===
  "ident"` branch); `emit-rust.ts` throws on a local identifier without `rustName` instead of
  falling back to the TS name. Add new receiver kinds to both.
- Flow states carry `contractLocals` (definite) and `maybeLocals` (unknown origin from state/struct/
  Vec/call) and are merged to at most two states per point (auth true/false, union of locals) so
  the analysis stays linear; own-funds checks include tokenTransfer and non-`// @view` client calls
  with `contractAddress()` or unknown-origin arguments.
- `@client` read methods are marked with a leading `// @view` / `/** @view */` comment (TS forbids
  decorators on interface members); `@view` contract methods may only call marked client methods
  (`TSB028` otherwise) and may not write state or call tokenTransfer.
- `scripts/auth-mutation-check.mjs` (CI) strips `.require_auth();` from a generated fixture and
  asserts the `<fn>_without_auth_is_rejected` test fails; generated auth tests use
  `assert!(matches!(result, Err(Err(_))))` so contract errors do not count as rejection.
- `src/compiler/property-corpus.ts` covers R4 sibling Vec names (`q`/`q_2`/`q_2_2`); keep it in
  sync with new scope cases. Root one-off edit scripts (`.*.py`) are gitignored; never commit them.
- TSB100 flow analysis tracks two things per path: `authorized` and the `contractAddress()`
  provenance of locals (`contractLocals` keyed by unique rustName). `if`/`switch` merge branch
  states, loops reach a fixed point over entry states (with `break`/`continue` states collected);
  `@public` warns only when `ownFundsViolation` is true (a path moves own funds unauthorized).
  Reasons are classified as `before-auth` (top-level effect before auth) vs `conditional`
  (branch/early return) to pick the TSB100 message.
- Warning gates: `denyAuthWarnings` = TSB100/TSB103 (mainnet/MCP defaults); `denyWarnings` =
  `--deny-warnings` (all). New warnings must be classified explicitly.
- `scripts/deploy-examples.sh` and `demo-fresh.sh` must keep stderr visible for result reads and
  invoke/deploy calls; only probes (`command -v`, `stellar keys address`) redirect stderr; tests
  assert this.
- Generated Rust tests add `<fn>_without_auth_is_rejected` for methods with `authRequired`
  (flow analysis: every return/throw/fallthrough path authorizes first; `flow.unauthorizedExit`
  must be false) using `Env::default()` without `mock_all_auths` and asserting
  `matches!(result, Err(Err(_)))`; methods that can throw before auth with default arguments
  (escrow.fund/refund) are skipped. Regenerate `tests/expected/registry-tests.rs` and re-run
  `scripts/rust-tests.sh` when changing them.
- `@client` read marker is strict: `// @view` or `// @view: ...` (or single-line `/** @view */`)
  alone on the line IMMEDIATELY before the method; any other mention of `@view` in leading
  comments gets TSB102 and does not mark the method. `parseClientInterface` checks the comment
  shape and end line. TSB102 is also used for `@allow` comments (see the TSB103 bullet).
- Unknown-origin own-funds warnings (state/struct/Vec/call, Address parameters, for...of over
  Vec<Address>) are intentionally conservative; `if (x == contractAddress()) throw` (then block
  always exits) proves x is not the contract and clears the mark. Client call arguments are only
  checked when the argument is Address-typed (`FlowContext.isAddressTyped`); the own-funds message
  is generic (does not say "through tokenTransfer").
- Emitter storage writes: `setTypes` pins `set::<DataKey, T>` when the value is purely numeric or
  an empty `[]` Vec literal; `scripts/literal-state-check.mjs` (CI) roundtrips every scalar type
  plus Map.set literals and `Vec` get ?? on the host.
- `??` is lazy: `emitNullish`/`emitNullishStep`/`emitFallbackText` keep `unwrap_or(...)` when the
  fallback is a plain leaf (literal, local, parameter) and emit `{ let __o/__f = ...; match ... {
  Some(__x) => __x, None => fallback } }` when it is a call, arithmetic, unary, state read or
  another `??`. `Map.get` goes through `emitMapGet(call, fallbackText, lazy)`. Never go back to a
  bare `unwrap_or` for non-leaf fallbacks: the fallback would run (and possibly trap or call
  another contract) even when the value exists.
- `Vec.isEmpty()` maps to `is_empty()` in both emitter paths (state/local and the call path); the
  method name is never emitted verbatim.
- Generated missing-auth tests: `matches!(result, Err(Err(_)))` when `returnsResult`, else
  `result.is_err()` (SDK reports host auth errors as Err(Ok(Error(Context, InvalidAction))) for
  no-throw methods). `auth-mutation-check.mjs` covers both fixtures; methods failing before auth
  with defaults cannot be caught by mutation (documented).
- Generated behavior tests come from `src/compiler/static-eval.ts` (`planBehaviorAssertions`):
  it simulates the constructor with default args (scalar/bool/map/vec/struct/enum constants) and
  each method once with the default arguments, once per parameter that has a renderable
  non-default value (`alternateStatic`: 1 for integers, `true`, `"t"`, the next unit enum variant,
  every struct field bumped) and once with all the alternates combined (when at least two
  parameters have one). Every case is independent: a deterministic `throw` yields
  `<fn>_rejects_default_arguments` (or `<fn>_rejects_arguments_<n>`) asserting
  `Err(Ok(crate::ContractError::Variant))` (error shape verified against the SDK); a deterministic
  return yields `<fn>_returns_default_value` (or `<fn>_returns_value_<n>`) as `assert_eq!` for
  plain methods and `match result { Ok(Ok(value)) => assert_eq!(..), .. }` (or `Ok(Ok(()))`) for
  methods that return `Result`; scalars, strings, unit enum variants and structs are rendered,
  `Vec` and `Address` are not. Anything unknown (loops that may run, switch, external calls,
  unknown branches/origins, payload enums) or any host abort drops only that case; keep the
  simulator conservative and re-run `scripts/rust-tests.sh` (188 tests) after changing it.
- Static-eval must clone values on reads/assignments (`cloneValue`) so local Vec copies do not
  alias state, keep a step budget (`MAX_SIM_STEPS`), and set `mayTrap` for host aborts (negative or
  >u32 integer intermediates, /0 or %0, `Vec.set` on state, reading an unset non-default state
  field, `requireAuth()` more than once in a call, any `@client` call or `unwrapCall`, a trap while
  evaluating an `emit(...)` payload, an unknown element pushed into a local Vec — the Vec becomes
  unknown). A trap only drops the case being simulated; the other argument vectors still produce
  plans (`u2-underflow` emits `f_returns_value_1` with `x = 1`). `scripts/behavior-fixtures-check.mjs`
  (CI) runs `tsoroban test` on the U1/U2/V5 fixtures and must stay green.
- Differential fuzzing: `src/compiler/fuzz-gen.ts` generates deterministic random integer
  contracts (kinds rotate `u32` / `i64` / `i128`) and `src/compiler/fuzz-addr.ts` generates
  Address contracts; both predict each call with a JS reference model and
  `scripts/differential-fuzz.mjs` (CI) compiles them via `writeBuildProject`, replaces
  `src/tests.rs` with the harness from `renderDifferentialHarness` (fresh env/contract per case),
  and requires exact agreement on values and host traps (default: 240 functions / 720 calls). Model
  rules that must stay aligned with the emitter: range trap per integer type (`INT_RANGES`) on
  every arithmetic op, `/` and `%` by zero trap, `MIN / -1` and `MIN % -1` trap for signed kinds,
  JS BigInt truncation and remainder signs match Rust, state starts from the constructor per fresh
  registration, local `Vec` copy, `for...of` snapshot, `for` update runs on `continue`, `??`
  fallbacks are lazy (the model only evaluates them when the key is missing, matching the emitted
  `match`; they mix plain leaves with subtraction, division and state reads), `isEmpty()` maps to
  `is_empty()`, and no constant-only arithmetic or literal-zero divisor is generated. Signed-kind
  literals must be bigint (`5n`);
  `Vec` get/set/len are `u32`-only so signed contracts have no `Vec` state and loop counters stay
  `u32`. Address model rules: ids 0-2 are `Address::generate` accounts, id 3 is the contract
  (`contractAddress()`), the owner is account 0, and those harnesses never call `mock_all_auths`,
  so `requireAuth()` reached on a path is predicted as a host trap. Never remove the
  `#![allow(arithmetic_overflow)]` / `#![allow(unconditional_panic)]` attributes in emitted
  `lib.rs`: constant-folded traps must compile and trap at runtime. After changing emitter or
  semantics, regenerate `tests/expected/*.rs` (the lib header changed) and run
  `node scripts/differential-fuzz.mjs` plus `scripts/rust-tests.sh` (188 tests).
- Own-funds flow: `switch` payload bindings enter maybeLocals when their type may carry an Address
  (`typeMayCarryAddress`), as do all non-scalar params; client args use `argMayCarryOwn` (object/
  array literals walk for contractAddress/maybe locals, other args require `isAddressTyped`).
  Guards `if (x ==/!= contractAddress())` refine the matching branch; `continue`/`break` leave a
  guarded path. Large integer literals (> i32::MAX) carry a Rust suffix from `NumberLiteral.rustType`
  (including inside unary `-`).
- Locals are block-scoped (`withScope` in validate.ts copies `state.locals` and restores it).
  Every declaration gets a unique Rust name from `allocateRustName` stored on `Local.rustName`
  and annotated on AST nodes (`VarDecl.rustName`, `ForOfStmt.rustName`, `SwitchCase.bindingNames`,
  `Ident.rustName`, `AssignTarget.rustName`); the emitter must always prefer the annotation over
  the TS name so sibling blocks (`q` / `q_2`) stay independent for `UseTracker`/`declLoopDepth`.
- TSB100 is path-sensitive (`containsEffect` + `analyzeStatement` returning fall states and a
  violation flag; `return` ends a path, `throw` reverts without violation, early bare `return` is
  fine; `@view` rejects state writes/tokenTransfer with TSB028, `@public` still warns on own funds).
- TSB103 lives in the same flow analysis (`hasUntrustedPayout` / `payoutViolation`): own funds
  leaving an authorized path (`tokenTransfer` with own or unknown source, or a non-view `@client`
  call whose payer argument may be ours — `PAYER_INDEX`: transfer/burn/approve 0,
  transfer_from/burn_from 1 — or with `contractAddress()` in its first argument) warn unless a
  stored address vouched for the payout on that path. `FlowState.facts` holds `auth:x`, `ok:x`
  (proven by `refineStates`/`provenBy` from equality with state, `Map.has` on a non-numeric map, a
  whitelist entitlement, or a balance check), `state:x`, `alias:x=y`, `trusted` (settled when an
  `auth:` meets an `ok:` or a discharged `okbal:`), and `debit:map=key` for every `this.map.set(key,
  ...)` on the path. Facts merge by intersection (`mergeFacts`) on every join, so a voucher on only
  one branch does not count; the exception is `when:ok=x` (a boolean local that holds a comparison,
  paired with `isfalse:x`), which survives the join.
- Balance vouchers (`okbal:x=map`, from `entmap:x=map`) only settle `trusted` when a matching
  `debit:map=x` is present (same path, same address, before the payout; `settleTrust` runs again
  after each expression, so a later debit counts). Vacuous checks prove nothing: `Map.has` on a
  numeric map (`isNumericMapField`), `b >= 0`, `b >= -x`; writing the balance back unchanged or
  increased is not a debit (`stateDebits` compares against the signer's entitlement).
  `remainderOf` (`rem:x=owner` / `remmap:x=map`) makes `r = b - x; if (r < 0) throw ...` prove the
  same as `b >= x`; `isCredit` rejects writing the balance plus anything (directly or through a
  `credit:` fact on a local, which `bindLocal` copies when the local is copied or added to:
  `nc = nb`, `nc = nb + 1n`, `nc = nb - 1n`, `nc = nb * 1n`, `nc = nb * 2n`, `nc = nb / 1n`, and carries `rem:n.field` / `remmap:n.field` when a
  struct local is copied: `const m: St = n`). Whitelist entitlements come from `?? false` maps (`entwl:x=map`).
  A balance inside a struct (`Map<Address, Stake>`) is tracked per `i128`/`u128` field as
  `stakes.amount` (`structBalances`, `amountFieldsOf`); `Map.has` on such a map does not vouch.
  `const n: St = { amt: s.amt - x, since: s.since }` records `rem:n.amt=owner` /
  `remmap:n.amt=st.amt` in `bindLocal`, and `stateDebits` turns a matching `this.st.set(who, n)`
  into `debit:st.amt=who` (a local with `amt: s.amt + x` records no remainder).
  `unless:x=y` records the negated comparison in a boolean local (`bad = who != owner;
  if (bad) throw`).
- `dropMutatedLocals` drops `state:` from a local `Vec` once `push`/`set` stores a value that does
  not come from state. `dirty` tracks state fields overwritten with non-state values
  (`this.owner = to` makes the field no longer trusted).
- `openWrites` + `checkOpenVouchers` add an advisory TSB101 on a method that lets any caller
  overwrite a state field another method trusts to pay out own funds (also when it is `@public`):
  `'g' lets any caller overwrite 'this.owner', and 'f' pays the contract's own funds trusting it`.
  The voucher set follows copies (`this.owner = this.pend` adds `pend`), and when this message
  fires it removes the generic auth-based TSB101 for the same method. `Map` fields are excluded.
  Each voucher stores `{ method, strong }`: a method that calls `requireAuth` on the field or
  passes it as a call argument replaces a weaker one that only compares against it, so the
  message names the method that really pays.
- `// @allow TSB103: reason` (or `TSB101`), alone on the line immediately above a method,
  suppresses that warning (`MethodDecl.allowedWarnings`, parsed in parse.ts). The reason is
  required; a misplaced marker (blank line or comment between, `/* */`, trailing on the same
  line, between the decorator and the method, above the class), an unknown code or an unused
  `@allow` is ignored and reported as TSB102 (`allowedWarningUsed`; `sourceComments` scans the
  rest of the file). Nothing can suppress TSB100. TSB101 (`authParamFinding`, with
  `paramAliases`/`ownLocals`) stays advisory for scalar state writes. Both TSB100 and TSB103 block
  mainnet/MCP (`denyAuthWarnings`). `--deny-warnings` denies all warnings.
- Chained `a ?? b ?? c` is legal when `b` is optional: the validator returns `Option<inner>` for
  `a ?? b` in that case, and `emitNullish` flattens the left-associative tree and emits it
  right-to-left (the last part may be a leaf `unwrap_or`, every earlier step is a lazy `match`).
- Reserved names: `None`/`Some`/`Ok`/`Err`, contract name and declared type names (via `valueName`),
  and `String`/`Symbol`/`Address`/`Vec`/`TokenClient`/`IntoVal`/`Val` as types. Contract methods
  named `new` or `try_<m>` when `m` exists are TSB026 (they collide with the SDK client's
  constructor and `try_` wrapper); a `@client` method named `new` is a TS construct signature and
  fails the parser (TSB001). The emitter calls
  `soroban_sdk::token::TokenClient` fully qualified (no `token::TokenClient` import) so a `@client
  interface Token` does not collide with the SDK import.
- `scripts/property-check.mjs` (CI, examples job) compiles `src/compiler/property-corpus.ts` with
  `cargo check`: every accepted corpus contract must compile; `tests/property.test.ts` asserts the
  same corpus passes `check` with zero errors. Add tricky accepted cases to the corpus when fixing
  generics of the emitter.
- Compiler temporary names (`__k`, `__o`, `__v`) are covered by reserving the whole `__` prefix in
  `nameLength` (`TSB026`, also applied to state fields); never emit a temporary outside that prefix
  and never drop the reservation.
- Integer literals go through `fits(value, type, negative)` with the unary sign applied by
  `inferNegativeNumber`; keep `I64_ABS_MIN`/`I128_ABS_MIN` in sync so `i64::MIN`/`i128::MIN` parse
  and out-of-range literals are `TSB003`. Emitting the raw magnitude with a leading `-` is valid
  Rust (verified with rustc).
- Build cache stamp (`.tsoroban-build.json`) also hashes `Cargo.toml`, `Cargo.lock` and
  `rust-toolchain.toml`; changing any generated project file template must keep those hashes in
  the stamp or builds silently reuse an old wasm.
- `--network` is validated in `args.ts` (`isValidNetwork`) and again at the top of `runDeploy`;
  adds exit 2 before reading the file or building.
- Example logic pinned by `tests/review-round2.test.ts`: escrow reads instance fields once into
  locals and rejects a non-positive amount in `fund` (`InvalidAmount = 4`, since constructors
  cannot throw); registry caps scores at 100, `has()` checks `active`, `deactivate` frees a slot
  and `register` reuses inactive entries; notes keeps `hasNote` pure and requires auth in `pin`;
  vault's withdraw burns the destination's shares (documented in the source); `demo-fresh.sh`
  never hides stderr for deploy/invoke/demo.
- `movesOwnFunds` follows `contractAddress()` through locals (`contractAddressLocals` in FnState)
  as well as the direct call.
- `Cargo.lock` / `PINNED_RUST` rule: see below; `tests/expected/*.rs` goldens must be regenerated
  after any example/emitter change and `scripts/rust-tests.sh` re-run when methods change.
- Parser invariants: `parseStatement` may only return `undefined` after recording a diagnostic
  (or for an empty `;`); a `switch` clause unwraps a single nested block, and a bare block
  elsewhere is `TSB001`. `parse()` first reads TypeScript's own `parseDiagnostics` (falling back
  to `ts.transpileModule(..., { reportDiagnostics: true })` in a try/catch) and returns `TSB025`
  for syntax errors instead of compiling a recovered AST.
- Naming: `nameLength` also enforces `TSB026` (valid Rust identifier, not a Rust keyword, not
  `env`/`DataKey`/`ContractError`/`Env`); user types get `TSB026` when they collide with a generated
  `<Client>Client`, and state fields are checked separately because they are only emitted as
  PascalCase `DataKey` variants (`TSB026` for invalid variants or Rust keywords such as `Self`,
  `TSB015` for variant collisions).
- TSB100 uses `guaranteesRequireAuth` (top-level call, or if/else / exhaustive switch where every
  branch authorizes) plus effects from `tokenTransfer` (own funds when the source is
  `contractAddress()`), client calls and `tryCall`; `@public` silences it. The gate lives in
  `buildContract` (`denyWarnings`), is passed through `deployContract`, defaults on in the MCP
  tools and for mainnet deploys, and is overridable with `--allow-warnings`.
- Traversal goes through `src/compiler/walk.ts` (`walkStatements`/`walkExpr`) for imports, TTL
  analysis, the clone pass and the requireAuth analysis; do not add another hand-written walker.
- Emitter details that findings tests pin: temporary state is never extended on read; `@temporary`
  reads still use the `if __o.is_some()` only for persistent; TTL constants are emitted only when
  a body emits the matching `extend_ttl`; structs derive `Clone, Debug, Eq, PartialEq`; values
  declared outside a loop are cloned on every value use inside it; comparisons are
  non-associative; `Symbol` literals are checked in the validator (`TSB027`).
- Reproducibility: every generated project gets `Cargo.lock` from `src/compiler/lockfile.ts` and
  `rust-toolchain.toml` pinned to `PINNED_RUST` (`1.101.0`). If you bump `soroban-sdk`, regenerate
  the lock template from a fresh crate and update `PINNED_RUST` only with a full redeploy/README
  hash refresh.
- `npm test`, `bash scripts/verify-examples.sh`, `bash scripts/warnings-check.sh` and
  `bash scripts/rust-tests.sh` must stay green before any commit.
- CLI startup depends on lazy imports: `src/cli.ts` must import the compiler (`check`, `build`,
  `deploy`, `test`, `fmt`, `lsp`, `mcp`) only with `await import(...)` inside the command, never at
  the top level; `explain`, `init`, `doctor` and `args` stay compiler-free. `doctor` runs the
  synchronous `diagnose` in tests and the concurrent `diagnoseAsync` in the CLI — keep both
  producing identical reports.
- Build cache: `buildContract` writes `.tsoroban-build.json` (version, sha256 of emitted Rust,
  wasm file name/size/sha256) after a successful real build and skips `stellar contract build`
  only when all of them still match and the wasm on disk hashes to the recorded value. Failed
  builds never write a stamp; `force: true` (CLI `--force`, build and deploy only) bypasses it.
  Tests inject `runner` to exercise the cache without the Stellar CLI (the CI `test` job has none).
- Do not ship the compiled tests in the npm package: `package.json#files` uses `dist/src` (bins
  live there), plus examples, skills and the docs listed; verify with `npm pack --dry-run`.

## Status

See [`docs/limitations.md`](docs/limitations.md). In short: no floating point, no generics beyond
`Map`/`Vec`/`Result`, struct fields are read-only, no `?` on `Result` (use `unwrapCall` or
`switch`), LSP is diagnostics-only, no mainnet deployment. Testnet only. The pre-mainnet checklist
is [`docs/mainnet.md`](docs/mainnet.md).
