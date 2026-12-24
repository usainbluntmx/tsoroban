# tsoroban

Write Soroban smart contracts in **TypeScript**, deploy **auditable Rust**.

`tsoroban` compiles a small, explicitly typed subset of TypeScript into idiomatic Rust built on
[`soroban-sdk`](https://github.com/stellar/rs-soroban-sdk), then builds the wasm with the official
Stellar toolchain. The deployed contract is a regular Soroban contract: same spec, same auth model,
same storage semantics, same bindings.

> **Status:** early scaffold (Day 0). The compiler lands on days 1–3 of the build schedule; this
> repository currently contains the CLI skeleton and its test suite.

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
  cli.ts            command line entry point
  args.ts           argument parser (pure, unit tested)
  version.ts        reads the version from package.json
  compiler/         (coming) parse -> validate -> IR -> emit Rust
tests/
  *.test.ts         node:test suites, compiled alongside src
examples/           (coming) counter, token, escrow contracts written in TypeScript
scripts/            (coming) verify and deploy examples against Stellar testnet
demo/               (coming) demo that calls the deployed contracts with generated bindings
```

## Roadmap

1. **v0.1.0** — compiler for a typed TypeScript subset (numbers, `Address`, `string`, `bool`,
   `Map`, events, errors, explicit auth and TTL) and three examples: `counter`, `token`, `escrow`,
   deployed to Stellar testnet.
2. Structs and enums, cross-contract clients, generated Rust tests.
3. Agent tooling: a skill and an MCP server so coding agents can write, check and deploy contracts.

## License

MIT
