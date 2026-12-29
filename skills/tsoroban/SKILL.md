---
name: tsoroban
description: Use when writing Soroban contracts in TypeScript. Compiles a typed TS subset to auditable Rust.
---

# tsoroban — Soroban contracts in TypeScript

`tsoroban` compiles a small, explicitly typed subset of TypeScript into Rust for Stellar Soroban
(`soroban-sdk 30.1.0`, target `wasm32v1-none`). The deployed contract is a normal Soroban contract:
same spec, same auth model, same storage semantics.

Use it when the user wants a Stellar/Soroban contract written in TypeScript, or wants a Rust
contract they can audit that started as TypeScript.

## Tools

If the tsoroban MCP server is configured (`tsoroban-mcp`, or `npx @zero-two-labs/tsoroban mcp`), use its tools:

| Tool | Purpose |
|---|---|
| `tsoroban_language` | Read the accepted subset, emitted Rust and every `TSB###` diagnostic. **Call first.** |
| `tsoroban_examples` | List examples (`counter`, `token`, `escrow`, `registry`, `order`, `vault`, `notes`, `board`, `staking`, `sep41`) or get one source |
| `tsoroban_explain` | Explain a `TSB###` diagnostic code (meaning + fix hints); use after a failed `tsoroban_check` |
| `tsoroban_check` | Validate `code` or `file`; returns `{ ok, diagnostics }` |
| `tsoroban_build` | Emit Rust + `stellar contract build`; returns wasm path, size, sha256 |
| `tsoroban_test` | Generate the Rust host tests and run `cargo test` (constructor state, smoke call per function, missing-auth rejection when every exit path authorizes first, plus deterministic default-argument error/return assertions; conservative on host aborts) |
| `tsoroban_deploy` | Build + `stellar contract deploy`; returns the contract id and the tx hash |
| `tsoroban_invoke` | Call a deployed function; simulated read by default, `send: true` to submit |

`tsoroban_build`/`tsoroban_deploy` are incremental: when the emitted Rust and wasm are unchanged
the Stellar CLI is skipped (pass `--force` on the CLI to rebuild anyway).

Without MCP, run the CLI: `tsoroban check <file.ts>`, `tsoroban build <file.ts> --out out [--force]`,
`tsoroban deploy <file.ts> --network testnet --source <identity> --alias <name> -- <ctor args>`,
`tsoroban invoke <id|alias> --network testnet --source <identity> [--send] -- <fn> [--arg value ...]`,
`tsoroban build <file.ts> --print-rust`, `tsoroban init <name> [--template basic|token|sep41]`,
`tsoroban explain <TSB###>`, `tsoroban doctor`, `tsoroban fmt <file.ts>`, `tsoroban lsp` (stdio
language server for editors).

## Workflow

1. `tsoroban_language` (or read `docs/language.md`) — do not guess the subset.
2. Pick the closest example with `tsoroban_examples` (`counter`, `token`, `escrow`, `registry`,
   `order`, `vault`, `notes`, `board`, `staking`, `sep41`); for a new project start from `tsoroban init <name>`.
3. Write the contract to a `.ts` file, then `tsoroban_check` until `ok` is true. Fix every
   diagnostic by its code; do not work around the validator.
4. `tsoroban_build` — read the generated Rust if the user wants an auditable review
   (`includeRust: true`).
5. `tsoroban_test` (or `tsoroban test <file.ts>`) — runs the generated Rust host tests with
   `cargo test`; fix the contract until they pass.
6. `tsoroban_deploy` on `testnet` with an identity the user already has in their Stellar CLI
   keystore (e.g. `dev`). Constructor arguments go in `ctorArgs` as CLI pairs
   (`["--admin", "G...", "--decimals", "7"]`).
7. Verify with `tsoroban_invoke` (simulated read first, then `send: true` to submit).

## Language cheat sheet

```ts
@error
export enum Error { InvalidAmount = 1, InsufficientBalance = 2 }

interface Profile { owner: Address; score: u32; active: bool }

@event
export interface Transferred { from: Address; to: Address; amount: i128 }

@contract
export class Vault {
  @instance admin: Address;
  @temporary draft: u32;
  @persistent balances: Map<Address, i128>;
  @persistent profiles: Map<Address, Profile>;

  @constructor
  init(admin: Address): void { this.admin = admin; }

  deposit(from: Address, amount: i128): void {
    from.requireAuth();
    if (amount <= 0n) throw Error.InvalidAmount;
    const current: i128 = this.balances.get(from) ?? 0n;
    this.balances.set(from, current + amount);
    emit(Transferred, { from: from, to: contractAddress(), amount: amount });
  }

  score(owner: Address): u32 {
    const fallback: Profile = { owner: owner, score: 0, active: false };
    const profile: Profile = this.profiles.get(owner) ?? fallback;
    if (!profile.active) {
      return 0;
    }
    return profile.score;
  }
}
```

- **Types:** `u32` (plain literals `42`), `u64`/`i64`/`i128` (bigint literals `42n`), `bool`,
  `Address`, `Symbol`, `string` (string literals `"text"` are allowed), `Map<K, V>` (only as
  `@persistent` state; the key is a scalar or a struct of scalars), `MuxedAddress` (method
  parameters only: `to.address()`, `to.id()`), `Vec<T>` (literals `[1, 2]`, methods `len`, `isEmpty`,
  `get(i) ?? default`, `push`, `set`; state Vec push/set is read-modify-write), structs
  (`interface`), user enums (`enum Status { Created, Paid }`, unit variants, values referenced as
  `Status.Paid`, `==`/`!=` allowed), and payload enums (`@union interface Command { Pause: void;
  Rename(name: string): void }`, consumed with `switch`). No floating point, no template literals,
  no `for...of`, no generics beyond `Map`/`Vec`.
- **State:** `@instance`, `@persistent`, `@temporary` decorators on class fields. `Map` is read with
  `.get(k)` (always unwrap with `?? default`), written with `.set(k, v)`, checked with `.has(k)`.
- **Auth:** explicit `who.requireAuth()` (works on `Address` values and `contractAddress()`). `TSB100`
  warns when a method writes state, sends funds (`tokenTransfer`) or calls another contract without
  a `requireAuth()` that runs on every path; it also warns when auth only happens in some branches.
  Mark an intentionally open method `@public`. `build`/`deploy` accept `--deny-warnings`; mainnet
  and the MCP tools deny warnings by default (`--allow-warnings` overrides on deploy).
- **Errors:** one `@error enum` named `Error` with explicit values from 1; `throw Error.X;` turns
  the method into `Result<T, ContractError>`.
- **Events:** `emit(Event, { field: value })`; every event field is required unless it is declared `name?: type`
  (numbers, `bool` and `string` only).
- **Structs:** read fields with `value.field` (read-only, cloned); build literals only where the
  struct type is known (`let x: T = { ... }`, `return { ... }`, `Map.set(k, { ... })`, `??`
  default). There is no `value.field = x`; build a new value and `set` it.
- **Control flow:** `if`/`else`, `else if`, `while`, `for (init; test; update)`, `for (const item
  of vec)` / `for (let item of vec)` over a `Vec<T>` (binding scoped to the loop, type from the
  element), `break`,
  `continue`, `switch` on an enum/`@union` (match semantics: no fallthrough, `case Enum.Variant` or
  `case Enum.Variant(a, b)`, exhaustive or with a last `default`, no `break` inside a case), `return`,
  `throw`. No `try`, `?.`, ternaries, arrow functions, imports, labelled loops. `break`/`continue`
  only inside loops (`TSB020`); a `for` header needs an assignment update like `i = i + 1`.
- **Builtins:** `emit`, `tokenTransfer(token, from, to, amount)`, `contractAddress()`, `now()`,
  `ledgerSequence()`,
  `tryCall(handle.method(args...))` (returns `Result<T>`; `T` = method return type or `void`).
  Declare `const res: Result<void> = tryCall(...)` / `Result<i128>` and `switch` it: `case
  Result.Ok:` (or `Result.Ok(value)`), `case Result.Err(err):` then `switch (err) { case
  InvokeError.Contract(code): ... case InvokeError.Abort: ... }`. `Result`/`InvokeError` only live
  in locals.
- **Cross-contract calls:** declare `@client export interface Token { transfer(from: Address, to: Address, amount: i128): void }`, then
  `const token: Token = clientAt(Token, address); token.transfer(from, to, amount);`. Client
  handles are locals only (not state/params/returns), created with `clientAt` and never reassigned
  (`TSB019`). A plain client call traps when the callee fails; use `tryCall` + `Result<T>` or
  `unwrapCall` when the failure must become a contract error.
- **Returns:** a non-void method must `return`/`throw` on every path. Inside a method that throws,
  `return x;` emits `return Ok(x);`.
- **Names:** every type, field, method, parameter and variable is at most 30 characters.

## Diagnostics

`file:line:col TSB### message`. One case per code; the fix belongs in the source, not the emitter.

- `TSB001` unsupported syntax / construct · `TSB002` unknown type, field, function or identifier
- `TSB003` numeric rule, type mismatch (incl. struct literal fields), or missing return path
- `TSB004` missing type annotation · `TSB005` name longer than 30 chars
- `TSB006` throw problem · `TSB007` Map misuse · `TSB008` requireAuth on a non-Address
- `TSB009` unsupported expression/method call, field access on a non-struct, untyped literal
- `TSB010` missing/duplicate `@contract` · `TSB011` optional value without `??`
- `TSB012` emit mismatch · `TSB013` throw/requireAuth in a `@constructor`
- `TSB014` state read in a `@constructor` · `TSB015` duplicate name
- `TSB016` invalid `@error` value · `TSB017` struct literal field missing/unknown/duplicate
- `TSB018` user enum problem (empty enum, variant with a value)
- `TSB019` cross-contract client problem (client type outside a handle, handle without `clientAt`, reassigned handle)
- `TSB020` loop control problem · `TSB021` `tryCall` misuse · `TSB022` `switch` problem (non-enum
  selector, non-exhaustive, misordered default, wrong labels/payload bindings) · `TSB023` `Result`
  misuse (outside a `tryCall` local, malformed, stored in data) · `TSB024` `unwrapCall` misuse
- `TSB025` TypeScript syntax error · `TSB026` reserved/conflicting name (Rust keyword, `env`,
  `DataKey`, `ContractError`, `None`/`Some`/`Ok`/`Err`, contract or type names, names starting with
  `__`, not a Rust identifier) · `TSB027` invalid `Symbol` literal (1-32 chars, `a-zA-Z0-9_` only)
- `TSB028` `@view` method writes state, calls `tokenTransfer`, or calls a `@client` method not marked
  with a `// @view` comment · `TSB101` warning: authorizes an `Address` parameter without a real
  guard and writes a scalar state field (compare with state or mark `@public`)
- `TSB100` warning: path-sensitive — an early `return`, branch or loop can reach an effect without
  `requireAuth()`; `@view` = read-only, `@public` = intentionally open (still warns on the
  contract's own funds); `TSB101` is advisory and does not block mainnet/MCP (`--deny-warnings`
  denies all warnings)

## Safety rules

- Never ask for, print or store secret keys or seed phrases. Deploy and send-invoke take a Stellar
  CLI **identity alias** (`dev`, `alice`, ...) resolved from the user's local keystore; `file` paths
  are read on the server machine only.
- Default to `testnet`. `mainnet` spends real funds: confirm with the user before deploying or
  sending a transaction there.
- Do not release or refund a live escrow, or transfer tokens, unless the user asked for it. Use a
  simulated `tsoroban_invoke` (no `send`) to inspect state.
- Report what actually happened: contract ids, hashes and diagnostics come from tool output.

## Prerequisites

Node >= 20, Rust stable with `rustup target add wasm32v1-none`, Stellar CLI 30.x on `PATH`, and a
funded testnet identity (`stellar keys generate dev --network testnet --fund`).
