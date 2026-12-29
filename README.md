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
> `deploy`, `invoke`, `init`, `doctor`, `explain`, the MCP server and a minimal LSP server work end to end;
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

### SEP-41 token in one command

```bash
bash scripts/demo-sep41.sh
```

It scaffolds the complete SEP-41 token from the `sep41` template in a temporary directory, deploys
it with fresh testnet identities, and walks the interface: `mint`, `approve`, `transfer_from`,
`transfer` to a `G...` and to a muxed `M...` address, `burn`, and an over-allowance call that must
be rejected with `Error(Contract, #3)`. It prints every `tx` hash and event and takes about a
minute; see [`docs/DEMO_SEP41.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/DEMO_SEP41.md).

Other ways to run it:

```bash
npm run demo                  # releases the open escrow below with the local `dev` identity
# docs/demo.mp4               -> 2:19 narrated walkthrough (rendered by scripts/render-demo-video.py)
npm run demo -- --read-only   # reads on-chain balances only; works with no key at all
bash scripts/demo-sep41.sh        # SEP-41 token end to end: init template, deploy, mint, approve, transfer_from, muxed transfer, burn
bash scripts/compare-rust.sh      # generated wasm vs hand-written Rust: sizes, lines and host resources (docs/comparison.md)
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
node dist/src/cli.js invoke my-token --network testnet --source dev -- balance --owner G...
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
[`docs/performance.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/performance.md) for the measured optimizations.
[`docs/mainnet.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/mainnet.md) is the pre-mainnet checklist;
[`docs/comparison.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/comparison.md) compares the generated wasm with hand-written Rust. `AGENTS.md` has the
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

A deployed contract instance is archived about 7 days after the last successful call that touched
`@instance` storage (a token `transfer` does not), so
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

Every transaction of the verified runs, and the flows exercised on testnet, are in
[`docs/deployments.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/deployments.md). The escrow release of the recorded demo is
`d4da5af90b7b1372801560c4b5f428402d9fd45a249da307520822bd813dc886`.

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

- **It is a subset.** No floating point, `try/catch`, template literals, string concatenation,
  ternaries, async or private helper methods. Structs are read-only values.
- **Cross-contract errors stay local.** `Result<T>` and `InvokeError` cannot be stored, returned or
  passed as parameters.
- **Generated tests are not full coverage.** They check construction, storage, rejected calls without
  a signature and results the compiler can prove; your business logic still needs its own tests.
- **The differential fuzzer** does not cover `switch`, structs, enums or `@client` calls yet.
- **Testnet only**, and nobody outside the project has audited the compiler or the example contracts.
  [`docs/mainnet.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/mainnet.md) collects what the toolchain enforces on mainnet and the
  checklist to follow before a mainnet deploy.
- **Minimal editor support.** The LSP server reports diagnostics; it has no completion or hover, and
  there is no packaged extension.

The full list, with the reason for each limit, is in
[`docs/limitations.md`](https://github.com/usainbluntmx/tsoroban/blob/main/docs/limitations.md).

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
  deployments.md    transactions and flows of the verified testnet runs
  limitations.md    what the compiler and its tests do not cover, in detail
  mainnet.md        what the toolchain enforces on mainnet and the pre-deploy checklist
  comparison.md     generated wasm vs hand-written Rust: sizes and host resources
  performance.md    measured optimizations: startup, incremental builds, package size, CI
  demo.mp4          2:19 narrated walkthrough (scripts/render-demo-video.py)
  demo-site.mp4     raw browser recording played as section 5 (scripts/record-demo-site.py)
  DEMO_SCRIPT.md    the video script, narration and regeneration steps
  DEMO_SEP41.md     the SEP-41 token demo (scripts/demo-sep41.sh)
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

1. **v0.3** — `check`, `build`, `test`, `deploy`, `invoke`, typed-client demo, structs, user enums,
   cross-contract client bindings, string literals, `Vec<T>`, `for`/`break`/`continue`, `tryCall`,
   payload enums (`@union`) with `switch`, typed cross-contract `Result<T>`/`InvokeError`,
   generated Rust tests, ten deployed examples (done).
2. Deploy to mainnet.
3. Agent tooling: MCP server (`tsoroban mcp`) and skill (`skills/tsoroban`) (done); expand the
   tools.

## License

MIT
