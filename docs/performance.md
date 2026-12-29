# Performance notes

Measurements taken on the development machine (Linux, Node 24.21.0, 4 cores, warm cargo target
cache) while preparing the hackathon submission. Numbers are representative, not benchmarks: the
point is the order of magnitude of each optimization and how to reproduce it.

## CLI startup

Commands that do not need the compiler no longer load it (the CLI imports `check`/`build`/`test`/
`fmt` only for the command that runs, and `doctor` probes the toolchain concurrently).

| Command | Before | After |
|---|---|---|
| `tsoroban --version` | 0.65 s | 0.09 s |
| `tsoroban explain TSB003` | 0.56 s | 0.10 s |
| `tsoroban doctor` | 1.29 s | 0.19 s |
| `tsoroban check examples/counter/counter.ts` | 0.63 s | 0.65 s |

`check` keeps its cost because it has to load `typescript` (the parser) — about 0.5 s of the
0.65 s; the compiler itself takes ~4 ms to check and ~0.6 ms to emit `examples/notes`
(200-iteration average, in-process).

Reproduce: `time node dist/src/cli.js --version`.

## Incremental builds

`tsoroban build` (and `deploy`) records a stamp (`.tsoroban-build.json` in the project directory)
with the version, sha256 of the emitted Rust, and the wasm size/hash. When the emitted Rust is
byte-identical and the wasm still matches the recorded hash, `stellar contract build` is skipped.
`--force` rebuilds unconditionally. The stamp also records the hashes of `Cargo.toml`, `Cargo.lock` and
`rust-toolchain.toml`, so a hand-edited profile or toolchain invalidates it.

| Case | Wall time |
|---|---|
| `tsoroban build examples/counter/counter.ts --force` (cargo warm) | ~2.0 s |
| `tsoroban build examples/counter/counter.ts` (cached, nothing changed) | ~0.7 s |
| of which node + `typescript` import | ~0.5 s |

The fast path is verified, not trusted: the stamp is ignored when the generated Rust changes, when
the wasm file's sha256 or size differs, when the stamp is missing, or when the tsoroban version
changes. Failed builds never write a stamp.

The pinned `Cargo.lock` template (54 kB) ships inside `src/compiler/lockfile.ts`; it is the only
reason the package grew after the first slimming pass, and it buys reproducible crates.

## Package contents

`package.json#files` ships only `dist/src` (not the compiled test suite) plus the examples, skills
and docs an agent needs.

| `npm pack --dry-run` | Before | After |
|---|---|---|
| packed size | 176.9 kB | 256.7 kB |
| unpacked size | 936.3 kB | 1.2 MB |
| files | 107 | 83 |

All three bins (`tsoroban`, `tsoroban-mcp`, `tsoroban-lsp`) live under `dist/src` and the packed
tarball was installed and exercised in a clean directory.

## CI

- The `test` job runs 705 tests in ~17 s.
- The `examples` job builds all ten crates, compiles them with `-D warnings`, and runs the 188
  generated Rust tests (missing-auth rejections plus deterministic error/value assertions) in ~2 minutes from a cold
  cargo cache (soroban-sdk compile dominates), and runs the compile property: 20 extra crates
  compile via `cargo check` against the shared target dir, the literal-state roundtrip check
  (numeric literals written to storage and read back on the host) and the auth mutation check on
  a throwing and a no-throw contract (baseline cargo test passes, stripped `require_auth()` makes
  the missing-auth test fail), plus `behavior-fixtures-check` (twelve `tsoroban test` fixtures for
  the U1/U2/V5 host-abort and growing-loop cases), and `sep41-check` (nine host tests of the SEP-41 token through
  the SDK's `TokenClient`).
- Workflow concurrency cancels superseded runs on the same ref.

## Considered and declined: repeated state-read elimination (CSE)

A scan of the examples (done before the SEP-41 example was added) found repeated reads of the same non-`Map` state field inside a
method: 8 methods, 12 repeated reads (`escrow.fund/release/refund`, `registry.register`,
`order.pay/ship/cancel`, `notes.labelOf`). Almost all repeats sit across an `if` boundary or a
cross-contract call, where a sound cache must be invalidated (a branch may write; a callee may
re-enter with a custom account/auth or a cross-contract call). A conservative straight-line CSE
would remove **one** storage read across all examples while adding flow analysis to the validator
and changing every wasm hash (forcing a full redeploy and evidence refresh). Correctness-per-line
did not justify it; revisit if the language gains method calls that the analysis can prove pure.
