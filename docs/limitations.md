# What is not done yet

Honest list of what a judge will not find in this repository:

- **Subset limits.** No floating point, no `try/catch`, no template literals or string
  concatenation, no `for...in`, no generics beyond `Map<K, V>`, `Vec<T>` and the built-in
  `Result<T>`, no async, no `?.` or ternaries. `Vec<T>` elements cannot be `Vec`/`Map`/`void`/client
  types. `switch` only matches on enums/`@union`/`Result`/`InvokeError` values (no JS fallthrough;
  `break` is rejected).
- **Two kinds of enums.** `enum Status { Created, Paid }` gives unit variants; `@union interface
  Command { Pause: void; Rename(name: string): void }` gives a payload enum (tagged union),
  compiled to a `#[contracttype]` enum with `Clone, Debug, Eq, PartialEq` and tuple variants.
  Payloads are consumed with an exhaustive `switch` (match semantics, no fallthrough). Neither kind
  has explicit variant values, and enum state has no default, so the constructor must set it.
- **Structs are read-only values.** Fields can be read (`profile.score`) and literal values built,
  but there is no `profile.score = x` and no per-field storage: a change rewrites the whole struct
  through `Map.set` or a state assignment.
- **Cross-contract errors are a local `Result`.** `tryCall(handle.method(...))` returns a typed
  `Result<T>` (`Result<void>` for a void method) that is switched over with
  `Result.Ok`/`Result.Err(err)`; `InvokeError.Contract(code)` carries the callee's contract error
  code and `InvokeError.Abort` means the callee trapped or the host call failed. There is no `?`
  operator: `unwrapCall(res, Error.X)` is the short form when every failure maps to one variant
  (it unwraps `Ok` and `throw`s `Error.X` on `Err`), otherwise use `switch`. `Result` and
  `InvokeError` only live in locals: they cannot be stored in state, returned, passed as
  parameters, or placed in structs, events, `Map` or `Vec` (`TSB023`). Client methods take and
  return value types (scalars, `Address`, `string`, `Symbol`, structs, enums, payload enums,
  `Vec`, `void`) — no `Map`.
- **Generated Rust tests cover more than smoke, not full behaviour.** `tsoroban test` emits
  `constructor_registers_the_contract`, `constructor_stores_state` (asserting the storage entries
  the constructor wrote), one `try_<fn>` smoke call per exported function, and — for methods where
  every path that returns, throws or falls through calls `requireAuth()` before exiting — a
  `<fn>_without_auth_is_rejected` test that runs with a real `Env::default()` (no `mock_all_auths`)
  and asserts the host error shape (`matches!(result, Err(Err(_)))` when the method can throw,
  `result.is_err()` otherwise); `<fn>_rejects_default_arguments` for methods where a static pass
  over the AST with default arguments and the default constructor state proves a specific
  contract error (for example `escrow.fund` → `InvalidAmount`, `escrow.refund` → `NotFunded`,
  `registry.register` → `Full`, `notes.pin` → `NotFound`); `<fn>_returns_default_value` when the
  default call is provably a concrete value or a success — scalars (`counter.increment` → `1u32`,
  `order.totalQty()` → `0u32`), strings (`notes.labelOf` → `"s"`), unit enum variants
  (`order.statusOf()` → `crate::Status::Created`), structs, `Result` successes
  (`notes.add` → `Ok(Ok(1u32))`, `order.addLine` → `Ok(Ok(()))`) — and one
  `<fn>_rejects_arguments_<n>` / `<fn>_returns_value_<n>` per parameter that can take a different
  value (1 for integers, `true` for booleans, `"t"` for strings, the next unit enum variant for
  enums, every field bumped for structs), with the other parameters at their defaults. The ten
  examples generate 188 tests on the host: 52 default-argument behavior assertions, 25 generated
  argument cases (one per overridable parameter plus an all-alternates combination) and 111
  registration, state, smoke and auth tests. The static pass
  (`src/compiler/static-eval.ts`) is conservative: switches, loops that may run, unknown branches,
  `Address` parameters, `Vec` returns and payload enums are skipped, and a `@client` call or
  `unwrapCall` counts as a possible abort; it also aborts a single case when its simulated path
  could trap on the host (integer overflow/underflow, division by zero, `Vec.set` out of range,
  reading an unset non-default state entry, `requireAuth()` twice in one call, a trap while
  evaluating an `emit(...)` payload), clones values like the language does (a local `Vec` copy is
  independent of state, and pushing an unknown element makes it unknown), and has a step budget. CI's mutation check cannot catch a
  method that fails for another reason before `requireAuth()` with default arguments. Methods
  that can throw before `requireAuth()` with defaults (`escrow.fund`/`refund`) still have no
  auth-rejection test (they have error tests instead). Business logic beyond these deterministic
  paths is covered by the compiler suite (705 tests with golden Rust files) and the on-chain runs
  in [`deployments.md`](deployments.md).
- **Differential fuzzing against a reference model.** `scripts/differential-fuzz.mjs` (CI) generates
  deterministic random contracts (`src/compiler/fuzz-gen.ts` and `src/compiler/fuzz-addr.ts`,
  fixed seed, configurable with `FUZZ_SEED`/`FUZZ_CONTRACTS`/`FUZZ_FUNCTIONS`) whose kinds rotate
  `u32` / `i64` / `i128` / `Address`. Integer contracts mix arithmetic in the chosen type
  (including overflow/underflow and division by zero traps; the signed kinds also get negative
  inputs, truncating division and remainder signs), state writes, `Map`, `Vec` (state and local
  copies, `u32` contracts only because `Vec` indices and `len()` are `u32`), `while`/`for`/
  `for...of`, `break`/`continue`, and sibling branches reusing the same local name. Address
  contracts cover equality against state and `contractAddress()`, `Map<Address, u32>`,
  `Vec<Address>`, `isEmpty()` and `requireAuth()` on the stored owner under a real `Env` without
  `mock_all_auths()`, so the host must abort exactly the paths where the model reaches it. `??`
  fallbacks mix plain leaves with subtraction, division and state reads, which checks that the
  fallback only runs when the value is missing. A JavaScript reference model evaluates the same
  AST and predicts a value or a host trap; every function is called with 3 inputs on a fresh
  contract instance. Default: 8 contracts × 30 functions × 3 calls = **240 functions, 720 host
  executions (259 traps, 461 values, 0 differences with the default seed)**. Any mismatch fails
  `cargo test` and the script; it does not cover `switch`, structs, enums or `@client` calls yet.
- **No mainnet deployment.** Everything is on testnet; [mainnet.md](mainnet.md) has the checklist
  for a first mainnet deploy.
- **Minimal LSP, no VS Code extension, no custom TS formatter.** `tsoroban lsp` (bin
  `tsoroban-lsp`) is a stdio Language Server Protocol server that publishes the `TSB###`
  diagnostics for opened/changed files (full-text sync); it has no completion or hover yet, and
  there is no packaged editor extension — point any LSP client at `tsoroban-lsp`. The TS source is
  plain TypeScript, so Prettier formats it; `tsoroban fmt` formats the generated Rust with rustfmt.
  Ergonomic CLI helpers: `tsoroban init` (basic, token and sep41 templates), `tsoroban invoke`
  (call a deployed contract; simulated read unless `--send`), `tsoroban doctor`, `tsoroban explain`.
- **The demo video is generated, with one live browser section.** `docs/demo.mp4` (2:19, 1280x720,
  narrated, 4.1 MB) is rendered from the repository's real commands, hashes, contract ids and test
  counts by `scripts/render-demo-video.py`; section 5 is `docs/demo-site.mp4`, a live capture of
  the browser compiler recorded by `scripts/record-demo-site.py` (edit → Rust regenerates, TSB001
  on its line, hover the line map). `docs/DEMO_SCRIPT.md` has the narration and the regeneration
  steps. The GIF (`docs/demo.gif`) and transcript (`docs/demo-transcript.txt`) are real captured
  runs.
