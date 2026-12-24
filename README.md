# tsoroban

Write Soroban smart contracts in **TypeScript**, deploy **auditable Rust**.

`tsoroban` compiles a small, explicitly typed subset of TypeScript into idiomatic Rust built on
[`soroban-sdk`](https://github.com/stellar/rs-soroban-sdk), then builds the wasm with the official
Stellar toolchain. The deployed contract is a regular Soroban contract: same spec, same auth model,
same storage semantics, same bindings.

> **Status:** Day 4. `tsoroban check`, `tsoroban build` and `tsoroban deploy` work end to end, the
> three examples are deployed to Stellar testnet, and `npm run demo` moves tokens through the
> deployed contracts using generated TypeScript bindings.

## Why

- **No new runtime.** The wasm is produced by `rustc` and `soroban-sdk`; the network sees a normal
  contract. Nothing about Soroban's determinism or safety guarantees changes.
- **The largest developer pool.** TypeScript/JavaScript is what most developers (and most AI coding
  agents) already write.
- **Auditable output.** The generated Rust is committed next to the TypeScript source and can be
  reviewed line by line. A source map links every generated line back to its TypeScript origin.

## Quickstart (development)

Requirements: Node.js >= 20, Rust (stable) with the `wasm32v1-none` target, and the
[Stellar CLI](https://github.com/stellar/stellar-cli).

```bash
git clone https://github.com/usainbluntmx/tsoroban.git
cd tsoroban
npm ci
npm test          # builds with tsc and runs the test suite (node:test)
node dist/src/cli.js --help

# validate, compile and deploy one contract
node dist/src/cli.js check examples/token/token.ts
node dist/src/cli.js build examples/token/token.ts --out out
node dist/src/cli.js deploy examples/token/token.ts --out out --network testnet --source dev \
  --alias my-token -- --admin G... --decimals 7 --name "Demo" --symbol DMO

# or run everything: all examples
bash scripts/verify-examples.sh    # build all three examples, check the wasm artifacts
bash scripts/deploy-examples.sh    # deploy to testnet and smoke test each contract
```

## Verified testnet deployments

Produced by `tsoroban build` / `tsoroban deploy` from the TypeScript sources on Stellar testnet
(Protocol 30, `soroban-sdk` 30.1.0):

| Contract | Source | Wasm | sha256 | Contract ID |
|---|---|---|---|---|
| Counter | `examples/counter/counter.ts` | 974 B | `9cc55c85b19ad073ae45f00082e93c7509a92808dbc43b4f8d076f370b23318e` | `CC5NLOABNJ6WCMHQSYETIVZETG4JH5ZL42BSYF2N4DZ3FIL2C6FQH5RQ` |
| Token | `examples/token/token.ts` | 3,254 B | `3c279114d7189ff4786b2db5f093114e526450ccb664165ea64f1a1ea2952cca` | `CDZYJBQ7GAFG4IQBCOE2GM2ETCL4KUA6FBWY4Z5GHUSZTQIKRXHSYLN2` |
| Escrow | `examples/escrow/escrow.ts` | 3,899 B | `5e5ecb7164a5a9970fa5d5cc7909fbe13d1b2b014476d91af1336812b2d14d1d` | `CDAVEWWMH3ZRTP2T2Z4IOMS5NPNQ4EGHWICMLTNEV2K43ED43J726JRL` |

An open escrow funded with 250,000 TSO (token above) is left for inspection:
`CB4MLJFCD2AWODP2VTYKP34XV2A2M4U54WD5GSQNZPP7UGBAXZWYRYBG` (alias `tso-escrow-open`).

The flow that was exercised on testnet: `mint` → `balance` → `transfer` (and
`Error(Contract, #2)` on insufficient balance, `Error(Auth, InvalidAction)` without the owner's
signature), plus `fund` → `release` on the escrow (`#4 TooEarly` and `#3 AlreadyReleased` on the
error paths).

## Demo

![tsoroban demo](docs/demo.gif)

```bash
npm run demo                  # releases the open escrow with the buyer's signature
npm run demo -- --read-only   # prints balances only
```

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

The GIF and [`docs/demo-transcript.txt`](docs/demo-transcript.txt) come from a real run against
testnet escrow `CBFO6CNN2UYNRFG4DESJ6GNX3FMSI6CM6MV2CKJH75K675K7WBMTCNZ5` (released by that run);
the escrow left open for inspection above is a fresh one. See
[`docs/DEMO_SCRIPT.md`](docs/DEMO_SCRIPT.md) for the 3-minute video script and
[`demo/README.md`](demo/README.md) for the demo environment variables.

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
    build.ts        writes the cargo project and runs `stellar contract build`
    deploy.ts       runs `stellar contract deploy` and parses the contract id
  runtime/
    tsoroban.d.ts   ambient types for your editor (Address, Map, i128, builtins)
examples/
  counter/counter.ts   token/token.ts   escrow/escrow.ts
demo/
  index.ts          typed-client demo: reads balances, releases the escrow
  clients/          bindings generated from the deployed contract specs
docs/
  language.md       the accepted TypeScript subset, the Rust mapping, diagnostics
  DEMO_SCRIPT.md    the 3-minute video script
  demo.gif          rendered demo run (scripts/render-demo-gif.py)
  demo-transcript.txt
scripts/
  verify-examples.sh   builds all examples and checks the wasm artifacts
  deploy-examples.sh   deploys the examples to testnet and smoke tests them
  render-demo-gif.py   renders docs/demo.gif from the transcript
tests/
  *.test.ts         node:test suites, compiled alongside src
  expected/*.rs     golden Rust output for the three examples
```

## Roadmap

1. **v0.1.0** — `check`, `build`, `deploy` and the typed-client demo (done); recording the
   3-minute video and submitting to Stellar Hacks: Full Orbit.
2. Structs and enums end to end, cross-contract clients, generated Rust tests.
3. Agent tooling: a skill and an MCP server so coding agents can write, check and deploy contracts.

See [docs/language.md](docs/language.md) for the language reference.

## License

MIT
