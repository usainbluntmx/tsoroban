# tsoroban

Write Soroban smart contracts in **TypeScript**, deploy **auditable Rust**.

`tsoroban` compiles a small, explicitly typed subset of TypeScript into idiomatic Rust built on
[`soroban-sdk`](https://github.com/stellar/rs-soroban-sdk), then builds the wasm with the official
Stellar toolchain. The deployed contract is a regular Soroban contract: same spec, same auth model,
same storage semantics, same bindings.

> **Status:** Day 1. `tsoroban check` parses, validates and lowers the example contracts
> (`counter`, `token`, `escrow`) to the contract IR; the Rust emitter and the `build` command land
> on Day 2. The test suite covers the parser, the validator and the IR.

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
```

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
  runtime/
    tsoroban.d.ts   ambient types for your editor (Address, Map, i128, builtins)
examples/
  counter/counter.ts   token/token.ts   escrow/escrow.ts
docs/
  language.md       the accepted TypeScript subset, the Rust mapping, diagnostics
tests/
  *.test.ts         node:test suites, compiled alongside src
```

## Roadmap

1. **v0.1.0** — `check` (done), the Rust emitter and `build` (Day 2), `deploy` and the testnet
   verification of `counter`, `token` and `escrow` (Day 3).
2. Structs and enums end to end, cross-contract clients, generated Rust tests.
3. Agent tooling: a skill and an MCP server so coding agents can write, check and deploy contracts.

See [docs/language.md](docs/language.md) for the language reference.

## License

MIT
