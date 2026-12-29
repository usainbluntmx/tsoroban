# tsoroban

**[Try it in your browser](https://tsoroban.zerotwolabs.xyz/)** ·
[Watch the 2:19 demo](https://github.com/usainbluntmx/tsoroban/blob/main/docs/demo.mp4) ·
[npm](https://www.npmjs.com/package/@zero-two-labs/tsoroban)

Write Soroban smart contracts in **TypeScript**, deploy **auditable Rust**.

`tsoroban` compiles a small, explicitly typed subset of TypeScript into idiomatic Rust built on
[`soroban-sdk`](https://github.com/stellar/rs-soroban-sdk), then builds the wasm with the official
Stellar toolchain. The deployed contract is a regular Soroban contract: same spec, same auth model,
same storage semantics, same bindings.

> **Status:** working v0.3 for Stellar Hacks: Full Orbit. `check`, `build`, `test`, `fmt`,
> `deploy`, `init`, `doctor`, `explain`, the MCP server and a minimal LSP server work end to end;
> ten examples are deployed to Stellar testnet, one of them a complete SEP-41 token checked with
> `soroban-sdk`'s own `TokenClient`, a typed-client demo moves tokens through a fresh
> escrow, and the compiler covers structs, enums, payload enums (`@union`) with `switch`, `Vec<T>`,
> `for`/`for...of`/`break`/`continue`, string literals and typed cross-contract
> `Result<T>`/`InvokeError` (with `unwrapCall` as the short form). What is not finished yet is
> listed in [What is not done yet](#what-is-not-done-yet).

## Who it is for

- **Soroban developers** who write TypeScript and want to ship contracts without learning the full
  Rust dialect first, while keeping a Rust artifact their team can audit.
- **AI coding agents**: TypeScript is the language models write most reliably, and the compiler
  rejects everything outside a small, explicit subset with stable diagnostics.

## Why

- **No new runtime.** The wasm is produced by `rustc` and `soroban-sdk`; the network sees a normal
  contract. Nothing about Soroban's determinism or safety guarantees changes.
- **The largest developer pool.** TypeScript/JavaScript is what most developers (and most AI coding
  agents) already write.
- **Auditable, warning-free output.** The generated Rust is committed next to the TypeScript
  source and can be reviewed line by line; a source map links every generated line back to its
  TypeScript origin. Parentheses are minimal, receivers and arguments are borrowed, only non-`Copy`
  values are cloned, and all ten examples compile with `cargo rustc -- -D warnings`.
- **Documented security model.** [`docs/security.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/security.md) covers what the compiler
  does and does not change, storage/auth/TTL rules, the toolchain pins, keys and residual risk.
- **Fast feedback.** `build` and `deploy` skip `stellar contract build` when the generated Rust
  and the wasm are unchanged (`--force` rebuilds); commands that do not need the compiler start in
  ~0.1 s; the npm package ships only `dist/src`. [`docs/performance.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/performance.md) has
  the measurements and what was deliberately skipped.

## How to run

```bash
npm install -g @zero-two-labs/tsoroban      # or `npx @zero-two-labs/tsoroban`

tsoroban init my-token --template token
tsoroban check my-token/my-token.ts
tsoroban test my-token/my-token.ts    # generates the Rust tests and runs cargo test
```

Requirements: Node.js >= 22.12, Rust (stable) with the `wasm32v1-none` target, and the
[Stellar CLI](https://github.com/stellar/stellar-cli). `rustfmt` is optional (only `tsoroban fmt`).
`tsoroban doctor` checks all of it. `check`, `explain`, `fmt`, `mcp` and `lsp` need Node only;
`build`, `test` and `deploy` also need the Rust toolchain and the Stellar CLI.

```bash
# toolchain setup
rustup default stable
rustup target add wasm32v1-none
# install the Stellar CLI (30.x): https://github.com/stellar/stellar-cli/releases

# from a clone (contributing, running the suite)
git clone https://github.com/usainbluntmx/tsoroban.git
cd tsoroban
npm ci
npm test
```

### The one command that starts the demo

```bash
bash scripts/demo-fresh.sh
```

It creates its own testnet identities, deploys a fresh token and escrow from the TypeScript
examples, funds the escrow, and releases it through the generated TypeScript bindings. It needs no
pre-existing key, address or contract and takes about 40 seconds with a warm Rust target directory
(the first `stellar contract build` compiles `soroban-sdk` once).

Other ways to run it:

```bash
npm run demo                  # releases the open escrow below with the local `dev` identity
# docs/demo.mp4               -> 2:19 narrated walkthrough (rendered by scripts/render-demo-video.py)
npm run demo -- --read-only   # reads on-chain balances only; works with no key at all
bash scripts/verify-examples.sh   # compiles the ten examples and checks the wasm artifacts
bash scripts/warnings-check.sh    # compiles every generated crate with cargo rustc -- -D warnings
node scripts/property-check.mjs   # compile 20 accepted corpus contracts with cargo check (CI)
node scripts/behavior-fixtures-check.mjs # tsoroban test on U1/U2/V5 host-abort fixtures (CI)
node scripts/sep41-check.mjs      # calls the SEP-41 example through soroban-sdk's TokenClient on the host (CI)
node scripts/differential-fuzz.mjs  # 240 random functions × 3 inputs vs JS model on host (CI)
node scripts/literal-state-check.mjs # roundtrip numeric literal state writes and Vec get ?? on the host
node scripts/auth-mutation-check.mjs # generated auth tests must fail when require_auth() is stripped
bash scripts/deploy-examples.sh   # deploys the ten examples to testnet, smoke tests them and extends their TTL (~58 days)
bash scripts/rust-tests.sh        # generates and runs the Rust host tests for the ten examples
node dist/src/cli.js test examples/registry/registry.ts
```

### Environment variables

All optional; no secrets are stored in the repository.

| Variable | Used by | Default |
|---|---|---|
| `TOKEN_ID` | demo | the verified token deployment below |
| `ESCROW_ID` | demo | the open escrow below |
| `DEMO_SELLER` | demo | the seller address of the recorded run |
| `DEMO_SOURCE` | demo | `dev` (identity in the local Stellar CLI keystore) |
| `DEMO_SECRET` | demo | unset; a Stellar secret key used instead of the keystore (never printed) |
| `RPC_URL` | demo | `https://soroban-testnet.stellar.org` |
| `CARGO_TARGET_DIR` | scripts | `~/.cache/tsoroban-target` |

Without `DEMO_SECRET` and without a matching identity in the Stellar CLI keystore, the demo falls
back to read-only mode and says so.

### Start a new contract

```bash
node dist/src/cli.js doctor                   # node, cargo, wasm32v1-none, stellar, rustfmt
node dist/src/cli.js init my-notes            # creates my-notes/ with my-notes.ts, README.md, .gitignore
node dist/src/cli.js init my-token --template token
node dist/src/cli.js check my-notes/my-notes.ts
node dist/src/cli.js build my-notes/my-notes.ts
node dist/src/cli.js test my-notes/my-notes.ts
node dist/src/cli.js explain TSB003           # what a diagnostic means and how to fix it
node dist/src/cli.js fmt examples/counter/counter.ts   # emitted Rust, rustfmt-formatted
```

### Compile and deploy one contract

```bash
node dist/src/cli.js check examples/token/token.ts
node dist/src/cli.js build examples/token/token.ts --out out --print-rust
node dist/src/cli.js test examples/token/token.ts        # generates src/tests.rs and runs cargo test
node dist/src/cli.js deploy examples/token/token.ts --out out --network testnet --source dev \
  --alias my-token -- --admin G... --decimals 7 --name "Demo" --symbol DMO
node dist/src/cli.js invoke my-token --network testnet --source dev -- balance --id G...
node dist/src/cli.js invoke my-token --network testnet --source dev --send -- mint --to G... --amount 100
```

`build` and `deploy` reuse the previous wasm when the emitted Rust is byte-identical and the wasm
still matches its recorded sha256 (`--force` rebuilds unconditionally). `--deny-warnings` turns any
warning into a failure; mainnet deploys and the MCP tools deny **TSB100** (missing/path-dependent
`requireAuth()`) and **TSB103** (paying out the contract's own funds after authorizing an address
that no stored owner, guard, debited balance or whitelist vouched for on every path) by default
(`deploy --allow-warnings` overrides, or opt a single method out with `// @allow TSB103: reason`
on the line above it); the advisory `TSB101` never blocks them.

See [docs/language.md](https://github.com/usainbluntmx/tsoroban/blob/main/docs/language.md) for the accepted TypeScript subset, the Rust mapping and
the `TSB###` diagnostics, [`docs/security.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/security.md) for the trust model and
[`docs/performance.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/performance.md) for the measured optimizations. `AGENTS.md` has the
short version for AI agents.

## Verified testnet deployments

Produced by `tsoroban build` / `tsoroban deploy` from the TypeScript sources on Stellar testnet
(Protocol 30, `soroban-sdk` 30.1.0):

| Contract | Source | Wasm | sha256 | Contract ID |
|---|---|---|---|---|
| Counter | `examples/counter/counter.ts` | 974 B | `9cc55c85b19ad073ae45f00082e93c7509a92808dbc43b4f8d076f370b23318e` | `CD7OUES5TKGJLKR2FFZ7XRJH4NZOLSDJFP2LIJ5GSAHKB7HZCATUMT4E` |
| Token | `examples/token/token.ts` | 3,254 B | `3c279114d7189ff4786b2db5f093114e526450ccb664165ea64f1a1ea2952cca` | `CB6T7R5HPAFFLCHLOP7NRNVZUCAB5JMI4AQHI5YH4O25N7LX3QGBQJUK` |
| Escrow | `examples/escrow/escrow.ts` | 3,769 B | `13abffb755d410fc0b8f46b88d3218b3550bd10f461391ac18592c0d1d9ea9a5` | `CBYOX4XHUEDU5X2GZAZIHLY2LJBG7IMGJGU5PLBI7F4LZIEGU44SQTTC` |
| Registry | `examples/registry/registry.ts` | 3,834 B | `5c06cdd94ad7a0aac552640a10308286baa248088506d7f7336cb61982332230` | `CBWHAYIJFTMBOEMQ5QNVRX75E4BL4SNAEOHMTWIL2NTTZGD5MP7LE3P7` |
| Order | `examples/order/order.ts` | 4,418 B | `de76728e39a99fedea838b0be30713859547d2c99f4eb95e62647adc17194c6a` | `CD57WQ7E2S7OIQRQK6X34AQ23NXTJH4FYNQCDGRNOAQAZR5IY4DZQXKU` |
| Vault | `examples/vault/vault.ts` | 3,240 B | `1f60f9bfcf8e6d4277e191ca13b5d48a23aa7e1a5270d62546bd0bf402d5dd70` | `CDWRK6AQTYYUGHE66ODJZL4WXJCSH6NXKE3NGSCUEVHFUWHRSMZS7EBK` |
| Notes | `examples/notes/notes.ts` | 6,718 B | `5fe938eff01843182a83a6d1099b9e7083043c463b5be09cdcde90d72753087d` | `CCRLHUEU4NR4P5ZTH3LN7IPHBT66S63OTHZYKJQ5KJRIECB42L32VJPK` |
| Board | `examples/board/board.ts` | 4,515 B | `13180ccf7ece79392014cabef6eaea471fc06caccc9a7b8ecbcfb358bb698448` | `CAZYXGLCYQ76FY5HZIK6IZPNA6M64IT2ENBZP5H56FBCWVDT2BLZU2LM` |
| Staking | `examples/staking/staking.ts` | 5,441 B | `282febc2672fad81f65322d3a95a4549135e7baa04149eeb2d7e9ab295692dd7` | `CA7ASNY262GOSORXL3JSM5X4PBWBH66C5UHWEZ7EJHPPMSEUEYQUOGXB` |
| Sep41 | `examples/sep41/sep41.ts` | 7,759 B | `bca3ce72ee2f42170820223e196fcf97416a3a1f219a62aab7221d0777f22a64` | `CAKGMPQL33MHPRONJH3BWIQIXGK3JSBNHMGIJUROM5KDQCJKFU3CKIYV` |

The on-chain wasm hash matches the local sha256 for every row
(`stellar contract info hash --contract-id <id> --network testnet`).

A deployed contract instance is archived about 7 days after its last use, so
`scripts/deploy-examples.sh` ends by extending every instance and wasm entry by 1,000,000 ledgers
(`stellar contract extend --id/--wasm-hash ... --durability persistent --ledgers-to-extend`,
about 58 days). The contracts in this table were extended to at least ledger ~7,458,564
(about 22 February 2027). Per-key entries written by users (token balances, staking positions)
keep the 30-day TTL the generated code gives them. A submitted transaction that touches an entry
renews it once less than 29 days remain; simulated reads do not. `stellar contract extend --id`
covers only the instance, so to extend one entry add `--key-xdr <key>`.

There are two token examples. `examples/token` is the short one: balances, `transfer` and `mint`.
[`examples/sep41`](https://github.com/usainbluntmx/tsoroban/blob/main/examples/sep41/sep41.ts) has the complete
[SEP-41](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0041.md) interface:
`allowance`, `approve`, `balance`, `transfer` (to `G...`, `C...` and `M...` addresses),
`transfer_from`, `burn`, `burn_from`, `decimals`, `name` and `symbol`, with their events and with
allowances that expire. `node scripts/sep41-check.mjs` compares its method signatures with
`soroban-sdk`'s `TokenInterface` and calls every method through the SDK's `TokenClient`, failures
included.

An open escrow funded with 250,000 TSO (token above) is left for inspection:
`CBYOX4XHUEDU5X2GZAZIHLY2LJBG7IMGJGU5PLBI7F4LZIEGU44SQTTC` (alias `tso-escrow`, buyer `dev`,
seller `alice`, deadline `1798783853` = 2027-01-01 06:10 UTC / 2027-01-01 00:10 CDMX, funded with
the token above). From that moment `refund` requires the buyer's signature, not the seller's. The demo reads it
by default. Earlier deployments in this README are kept as history; `tso-escrow-open`
(`CCDHGCAQ…`) is the retired escrow from before the refund fix.

Transactions from the verified runs:

- escrow release (demo run): `d4da5af90b7b1372801560c4b5f428402d9fd45a249da307520822bd813dc886`
- registry register/bump (deploy script run): tx `efc0fa77a07f3b9d31244fdc71fd05dbc76fad55e02c3213942a71e227bce488`
- self-contained judge demo run: token `CAYPZOHUEPFIFAVFRPL3UEDBSWC6OD4GXRYI6JIY6GOWP4T5YLU2NH5X`, release tx
  `c2793bfc7bcea8890b6538c5d571b0cd5ee5c77691c6a9360c585bfb4506895f`
- escrow refund after the deadline, signed by the buyer (`tso-escrow-late`): balance 8,498,400 →
  8,499,400, tx `22af6239f019b85a19767705556b44d911fe454a0625a1c6c05e16d7e033fe10`
- escrow refund before the deadline, signed by the seller (`tso-escrow-cancel`): tx
  `6975eedce876b1eb3fa2c1558e3e86b956893e588b867b9444407d00e9129542`
- escrow release smoke with 700 units (`tso-escrow-release`): tx
  `41b923cf812b57688ac28dd6202f9a4ef934128bc483424188e96ce01ef1a4af`; registry redeployed as
  `tso-registry`: `register` → `has` true → `bump` 3 → 8 → `scoreOf` 8 → `count` 1
- current `tso-escrow` funded (250,000 TSO): tx `ba23a1c9c888a2571fd92b0704b6f75f510203c32da26644010df94541f5079e`;
  a zero-amount escrow is rejected in `fund` with `Error(Contract, #4)` (InvalidAmount)
- previous `tso-registry` `CBZXHRN4…` (capacity 10, before the `register` cap): `register` tx
  `b941c1ed3c1987a4c4e78a0955934c31274821a021f26980d55bb7794f3b80f7`, `bump` by 100 caps at 100,
  `deactivate` tx `b7c8646683d9068865d990ef617da42671fbe50a5f72eb20a0704cd6672e4613` (has → false,
  count → 0), re-`register` tx `397fecb4ef743c0c0d42e4d6115c2b9b099eb436c8f8672e5b3a29a0c7ebd8ef`
  (has → true, count → 1, score 7)
- current `tso-registry` `CBWHAYIJ…` (capacity 10): `register(dev, 500)` tx
  `556a4d02da2e4bc0918607267fcf7940ac37de8506931c52fe6aeaf55f7d5bdc` → `has` true, `scoreOf` **100**
  and `count` 1 (register clamps above 100), `bump(dev, 100)` tx
  `b6377aa00c5e3e42c62faba70247a2c89d23af7eb82d9499d61067cf3149b3fa` → still 100
- current `tso-staking` `CA7ASNY2…`: `fundRewards(dev, 1000)` tx
  `966bea0aacad0d2ce9c46d1a143ee358d72eed6a891ca560c40fd08bed68f0d6` → pool 1000; `claim(dev)` tx
  `393f569c5f2428b51050e73c0a3baf3d3ae58a953ae4d123673b6f2797a555d2` → position 15, pool 990
  (an early `claim` is `#3 TooEarly`, and a claim with an empty pool is `#4 RewardsExhausted`)
- current `tso-notes`: `add` tx `66b1f43e914e9bca2126955e30eb64afc720c32f6adb94001810c0c2373b0306`; `hasNote(0)`
  → true with `pinnedCount` still 0 (pure view); `pin(0)` tx
  `b02598c6f61486e7cacba30eaab0dd0b0f428e7a2ca449fa4e31cfd7a2007ce9` → `pinnedCount` 1; `pin(5)`
  fails with `Error(Contract, #2)` (NotFound)

The flows exercised on testnet: `mint` → `balance` → `transfer` (with `Error(Contract, #2)` on
insufficient balance and `Error(Auth, InvalidAction)` without the owner's signature), `fund` →
`release` (buyer) and `refund` on the escrow — before the deadline `refund` requires the seller's
signature, from the deadline on it requires the buyer's, a second `release`/`refund` returns
`#3 AlreadyReleased`, and `fund` rejects a non-positive amount with `#4 InvalidAmount` —,
`register` (clamps above 100) → `has` → `bump` (while loop, struct field reads, `@temporary` write,
cap at 100) → `deactivate` (`has` false, `total` 0) → `register` again reusing the slot →
`scoreOf` → `count` on the registry, `addLine` → `pay` → `ship` on the order (`statusOf` returns
`Created` → `Paid` → `Shipped`, `lineStatus` returns the enum stored in the map), and `deposit` →
`withdraw` on the vault (which calls the token contract through its generated `TokenClient`:
share and `tokenBalance` move 1000 → 600, and the token records the vault's own balance), and
`add` → `noteAt` → `hasNote` (pure view) → `pin` (auth + Vec push on state, rejects unknown indexes
with `#2 NotFound`) → `setTag` → `tagAt` on the notes (Vec state and locals, strings, `for` loops
with `break`/`continue`); a `pay` with an amount larger than the balance returns
`Error(Contract, #3)` — the `tryCall` boolean turning the token's error into `TransferFailed`
instead of a trap), and `describe`/`apply` on the board take a `Command` `@union` value
(`Pause` for the unit variant; `{"Rename":"alpha"}` and `{"Add":["G...","5"]}` for payload
variants), switch over it, bind the payload and update state/events; `Pause` then makes `Add`
return `Error(Contract, #1)`.

## Demo

![tsoroban demo](https://raw.githubusercontent.com/usainbluntmx/tsoroban/main/docs/demo.gif)

The demo uses typed clients generated from the deployed contract specs
(`npx @stellar/stellar-sdk generate`), reads the token balances of the escrow, the buyer and the
seller, calls `escrow.release()`, and prints the before/after:

```
balances before:
  escrow   250000
  buyer    8500000
  seller   1250000

calling escrow.release() through the generated TypeScript client…
  tx       d4da5af90b7b1372801560c4b5f428402d9fd45a249da307520822bd813dc886

balances after:
  escrow   250000 -> 0
  buyer    8500000 -> 8500000
  seller   1250000 -> 1500000
```

The GIF and [`docs/demo-transcript.txt`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/demo-transcript.txt) come from a real run against an
earlier token and escrow instance (token `CDZYJBQ7…LN2`, escrow `CBFO6CNN…TNZ5`, released by that
run); the deployments listed above are the current ones, and the escrow left open for inspection is
fresh. `npm run demo` releases that open escrow; use `--read-only` to look without sending. See
[`docs/DEMO_SCRIPT.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/DEMO_SCRIPT.md) for the 3-minute video script (the demo video is
optional for the hackathon) and [`demo/README.md`](https://github.com/usainbluntmx/tsoroban/blob/main/demo/README.md) for the demo details.

## Agent tooling (MCP server and skill)

Coding agents can write, check, build, test, deploy and call contracts through a Model Context
Protocol server over stdio. It ships with the package as `tsoroban-mcp` (`tsoroban mcp` starts the same
server):

```json
{
  "mcpServers": {
    "tsoroban": { "command": "tsoroban-mcp" }
  }
}
```

The server ships in the npm package: after `npm install -g @zero-two-labs/tsoroban` the config above
works as is. Without a global install use
`{"command": "npx", "args": ["-y", "@zero-two-labs/tsoroban", "mcp"]}`.

Editors can use the stdio LSP server instead: point the client's language-server command at
`tsoroban-lsp` (or `node /abs/path/to/tsoroban/dist/src/cli.js lsp`) for `.ts` contract files and
it publishes the compiler diagnostics as you type.

> **Editor shows red squiggles?** Add `// @ts-nocheck` as the first line of the contract. The
> TypeScript language service does not know tsoroban's decorators; `tsoroban check` and
> `tsoroban-lsp` still report every real error.

| Tool | What it does |
|---|---|
| `tsoroban_language` | Returns `docs/language.md`: the accepted subset, emitted Rust and diagnostics |
| `tsoroban_examples` | Lists the examples or returns one example's TypeScript source |
| `tsoroban_check` | Validates `code` or `file` → `{ ok, diagnostics }` |
| `tsoroban_explain` | Explains a `TSB###` code (meaning and hints) — same content as `tsoroban explain` |
| `tsoroban_build` | Emits Rust, runs `stellar contract build` → wasm path, size, sha256 (and the Rust with `includeRust`) |
| `tsoroban_test` | Writes the generated `#[cfg(test)]` Rust tests and runs `cargo test` → `{ ok, passed, failed }` |
| `tsoroban_deploy` | Builds and runs `stellar contract deploy` → contract id and `transactionHash` |
| `tsoroban_invoke` | Runs `stellar contract invoke`; simulated read by default, `send: true` to submit |

The server never receives secrets: deploy and send-invoke take a Stellar CLI **identity alias**
(`dev`, `alice`, …) resolved from the local keystore, and `mainnet` spends real funds. Errors come
back as MCP `isError` results with the compiler diagnostics or the CLI output. The stdio server is
covered by `tests/mcp.test.ts` (tools list, `check`, `language`, `examples` over a real stdio
client; the other tools are unit tested with injected runners); during development it also
deployed the counter and ran `increment` / `value` on testnet. The CLI adds `invoke` (the same
wrapper over `stellar contract invoke`: a simulated read by default, `--send` submits and prints
`tx: <hash>`), `init` (basic, token and sep41 templates), `doctor`, `explain` and `fmt` (the
emitted Rust formatted with `rustfmt`).

[`skills/tsoroban/SKILL.md`](https://github.com/usainbluntmx/tsoroban/blob/main/skills/tsoroban/SKILL.md) is an agent skill (Claude Code, Codex,
Cursor, Hermes) with the workflow and the language cheat sheet, and [`llms.txt`](https://github.com/usainbluntmx/tsoroban/blob/main/llms.txt) indexes
the repository for agents.

## What is not done yet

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
  paths is covered by the compiler suite (704 tests with golden Rust files) and the on-chain runs
  above.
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
- **No mainnet deployment.** Everything is on testnet.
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

## Layout

```
src/
  cli.ts            command line entry point (check, build, deploy)
  args.ts           argument parser (pure, unit tested)
  version.ts        reads the version from package.json
  diagnostics.ts    TSB### diagnostic formatting
  compiler/
    parse.ts        TypeScript AST -> subset AST (unsupported syntax is rejected)
    validate.ts     type checks, auth rules, storage rules, throw/emit rules
    ir.ts           contract IR (state, functions, events, errors, features)
    check.ts        parse -> validate -> IR pipeline behind `tsoroban check`
    emit-rust.ts    IR -> soroban-sdk Rust, clone pass, line map, project scaffolding
    emit-tests.ts   IR -> the generated #[cfg(test)] Rust test module (src/tests.rs)
    walk.ts         single AST walker used by imports, TTL analysis and the clone pass
    lockfile.ts     pinned Cargo.lock template written into every generated crate
    explain.ts      TSB### diagnostics catalog shared by `explain` and the MCP server
    init.ts         `tsoroban init` templates    fmt.ts  rustfmt wrapper for the emitted Rust
    build.ts        writes the cargo project and runs `stellar contract build`
    test.ts         writes the project with tests and runs `cargo test`
    deploy.ts       runs `stellar contract deploy` and parses the contract id
  runtime/
    tsoroban.d.ts   ambient types for your editor (Address, Map, i128, builtins)
  mcp/
    tools.ts        MCP tool handlers (check, build, test, deploy, invoke, reference)
    server.ts       MCP server with the eight tools, registers them on an McpServer
    stdio.ts        tsoroban-mcp entry point (stdio transport)
examples/
  counter/counter.ts   token/token.ts   escrow/escrow.ts   registry/registry.ts
  order/order.ts       vault/vault.ts    notes/notes.ts     board/board.ts
  staking/staking.ts   sep41/sep41.ts
demo/
  index.ts          typed-client demo: reads balances, releases the escrow
  clients/          bindings generated from the deployed contract specs
skills/
  tsoroban/SKILL.md agent skill: workflow, language cheat sheet, diagnostics, safety rules
llms.txt            agent index of the repository
docs/
  language.md       the accepted TypeScript subset, the Rust mapping, diagnostics
  security.md       trust boundaries, storage/auth/TTL rules, toolchain pins, residual risk
  performance.md    measured optimizations: startup, incremental builds, package size, CI
  demo.mp4          2:19 narrated walkthrough (scripts/render-demo-video.py)
  demo-site.mp4     raw browser recording played as section 5 (scripts/record-demo-site.py)
  DEMO_SCRIPT.md    the video script, narration and regeneration steps
  demo.gif          rendered demo run (scripts/render-demo-gif.py)
  demo-transcript.txt
scripts/
  demo-fresh.sh        self-contained judge demo (own keys, deploy, fund, release)
  verify-examples.sh   builds all examples and checks the wasm artifacts
  warnings-check.sh    compiles every generated crate with cargo rustc -- -D warnings
  deploy-examples.sh   deploys the examples to testnet and smoke tests them
  rust-tests.sh        runs the generated Rust host tests for every example
  sep41-check.mjs      calls the SEP-41 example through soroban-sdk's TokenClient
  render-demo-gif.py   renders docs/demo.gif from the transcript
  render-demo-video.py renders docs/demo.mp4 from SECTIONS plus the narration clips
  make-demo-voices.py  generates the eight narration clips (edge-tts, en-US-AndrewNeural, -8%)
  record-demo-site.py  records docs/demo-site.mp4 (headless Chromium, CDP screencast)
tests/
  *.test.ts         node:test suites, compiled alongside src
  expected/*.rs     golden Rust output for the ten examples
  host/sep41.rs     host tests appended by scripts/sep41-check.mjs
  expected/registry-tests.rs   golden generated Rust test module
```

## Roadmap

1. **v0.1** — `check`, `build`, `test`, `deploy`, typed-client demo, structs, user enums,
   cross-contract client bindings, string literals, `Vec<T>`, `for`/`break`/`continue`, `tryCall`,
   payload enums (`@union`) with `switch`, typed cross-contract `Result<T>`/`InvokeError`,
   generated Rust tests, ten deployed examples (done).
2. Deploy to mainnet.
3. Agent tooling: MCP server (`tsoroban mcp`) and skill (`skills/tsoroban`) (done); expand the
   tools.

## License

MIT
