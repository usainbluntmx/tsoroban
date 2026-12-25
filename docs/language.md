# The tsoroban language (v0)

`tsoroban` compiles one TypeScript file into one Soroban contract. This page documents the subset
that the compiler accepts, the Rust it emits, and the diagnostics it reports. Everything here is
enforced by the test suite.

## File shape

A contract file has exactly one `@contract class`, any number of `@error enum` (at most one),
plain `enum` declarations (user enums), `@event interface` declarations, plain `interface`
declarations (structs), and `@client interface` declarations (cross-contract clients). Imports, type aliases, top-level statements and classes without
`@contract` are rejected.

```ts
@error
export enum Error { InvalidAmount = 1, InsufficientBalance = 2 }

@event
export interface Transfer { from: Address; to: Address; amount: i128 }

interface Position { owner: Address; amount: i128 }

@contract
export class Token {
  @instance admin: Address;
  @persistent balances: Map<Address, i128>;

  @constructor
  init(admin: Address): void { this.admin = admin; }

  transfer(from: Address, to: Address, amount: i128): void {
    from.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    const fromBalance: i128 = this.balances.get(from) ?? 0n;
    if (fromBalance < amount) throw Error.InsufficientBalance;
    this.balances.set(from, fromBalance - amount);
    this.balances.set(to, (this.balances.get(to) ?? 0n) + amount);
    emit(Transfer, { from: from, to: to, amount: amount });
  }
}
```

## Types

| Type | Notes |
|---|---|
| `u32`, `u64`, `i64`, `i128` | Integers only. `u32` uses plain literals (`42`); the wider types use bigint literals (`42n`). Floats are rejected. |
| `bool` | `true` / `false` |
| `Address` | Accounts (`G...`) and contracts (`C...`). `addr.requireAuth()` is the only auth primitive. |
| `string`, `Symbol` | Soroban `String` and `Symbol`. String literals (`"text"`) become `String::from_str`; the same literal in a `Symbol` position becomes `Symbol::new`. |
| `Map<K, V>` | Only as a `@persistent` state field. One ledger entry per key. `K` must be scalar. Methods: `get(k)` (must be unwrapped with `??`), `set(k, v)`, `has(k)`. |
| `Vec<T>` | Soroban `Vec`: state field (any durability), local, parameter, return type, struct field, `Map` value. `T` is a value type (no `void`, no nested `Vec`, no `Map`, no client type). Literals: `[1, 2, 3]` where a `Vec<T>` is expected. Methods: `len()`, `isEmpty()`, `get(i)` (optional, unwrap with `??`), `push(x)` and `set(i, x)` (mutable local or state field). |
| `enum` | Unit-only `#[contracttype]` enum (`enum Status { Created, Paid }`). No payload variants, no explicit values (the `@error` enum is separate). Values are `Status.Paid`; `==` and `!=` work. Usable as state, parameter, return, struct field, `Map` value and event field; not as a `Map` key. |
| `interface` | `#[contracttype]` struct: fields may be scalar, struct, or `Address`. No recursion, no `Map`. Read fields with `value.field`; build values with a struct literal. |

## Strings and Vec

- String literals: `const label: string = "board";`, comparisons `this.label == "board"`, and
  literals in `Symbol` positions (`emit(Event, { tag: "x" })`). Template literals and
  concatenation are not supported.
- `Vec<T>` literals: `const marks: Vec<u32> = [1, 2, 3];` (the expected type must be known; `[]`
  gives an empty Vec). A `Vec` state field reads as an empty Vec when unset.
- `this.items.push(x)` / `this.items.set(i, x)` on a state Vec compile to a read-modify-write block
  (read, mutate, `set` back, extend the TTL). On a local they compile to `push_back` / `set` and the
  local is emitted as `mut`. `push`/`set` need a mutable local or a state field: const locals,
  parameters and struct fields cannot be mutated (`TSB001`). `Vec.get(i)` returns an optional value
  and must be unwrapped with `??` (`TSB011`).
- Element/index argument types are checked (`TSB003`); other method names are `TSB009`. A `Vec` of
  client types is `TSB019`; `Vec<void>`, `Vec<Vec<...>>`, `Vec<Map<...>>` and `Vec` with the wrong
  arity are `TSB007`.

## Loops: for, break and continue

```ts
for (let i: u32 = 0; i < values.len(); i = i + 1) {
  if ((values.get(i) ?? 0) == 0) continue;
  if (total > 100) break;
  total = total + (values.get(i) ?? 0);
}
```

- A `for` header needs an initializer (a typed `let`/`const` or an assignment), a `bool` condition
  and an assignment update (`i = i + 1`; `i++` is not supported). The body must be a block.
- `break` and `continue` work inside `for` and `while`; outside a loop they are `TSB020`. Labels are
  not supported.
- Emitted Rust: a `for` becomes a labelled `loop` with an early-exit `break`, a labelled block
  around the body (so `continue` skips to the update) and the update at the end; `while` keeps
  plain `break`/`continue`.

## Cross-contract clients

```ts
@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  balance(owner: Address): i128;
}

@instance token: Address;

send(from: Address, amount: i128): i128 {
  from.requireAuth();
  const token: Token = clientAt(Token, this.token);
  token.transfer(from, contractAddress(), amount);
  return token.balance(contractAddress());
}
```

- `@client export interface Name { method(params): ReturnType }` declares the functions of another
  contract. Methods take plain `name: type` parameters and an explicit return type (`void` allowed);
  parameter and return types are value types (scalars, `Address`, `string`, `Symbol`, structs,
  enums); `Map` and client types are rejected (`TSB007`, `TSB019`). At least one method is required.
- A **client handle** is a local created with `clientAt(Name, address)` and declared with the client
  type: `const token: Token = clientAt(Token, this.token);`. The address may be any `Address`
  expression (a parameter, state, `contractAddress()`). Client types cannot be state fields, method
  parameters, return types, struct fields, locals without `clientAt`, or reassigned (`TSB019`).
- Call methods as `token.transfer(from, to, amount)`; argument count and types are checked against
  the interface (`TSB003`), unknown methods are `TSB002`. A `void` method is used as a statement; a
  value-returning method can be assigned or returned.
- Emitted Rust: a `#[derive(Clone)] pub struct NameClient<'a> { env: &'a Env, address: Address }`
  with `new(env, &address)` and one method per interface function that builds
  `soroban_sdk::vec![env, arg.into_val(env), ...]` and calls
  `env.invoke_contract(&self.address, &Symbol::new(env, "name"), args)`, plus a `try_<name>` that
  returns `bool` through `try_invoke_contract`. Each handle declaration
  emits `let token = TokenClient::new(&env, &(address));`.
- **Handling failures.** A plain client call uses `invoke_contract`, which panics if the callee
  returns an error or traps. Wrap the call in `tryCall(...)` to get a `bool` instead:

  ```ts
  const ok: bool = tryCall(token.transfer(from, to, amount));
  if (!ok) throw Error.TransferFailed;
  ```

  `tryCall` accepts exactly one client method call (`TSB021`) and emits the generated
  `try_<method>` on the client, built on `try_invoke_contract::<T, soroban_sdk::Error>` and
  returning `matches!(..., Ok(Ok(_)))`. The subset has no `Result` type, so `tryCall` reports
  success/failure without the callee's error value. The older
  `tokenTransfer(token, from, to, amount)` builtin still exists and is equivalent to a `transfer`
  client call.

## Enums

```ts
enum Status { Created, Paid, Shipped, Cancelled }

@instance status: Status;

@constructor
init(): void { this.status = Status.Created; }

pay(): void {
  if (this.status != Status.Created) throw Error.WrongStatus;
  this.status = Status.Paid;
}
```

- Declared with a plain `enum` (no decorator) and plain variant names. `@error enum Error` is the
  separate error enum and still requires integer values.
- A variant is referenced as `Enum.Variant` and compiles to `Enum::Variant`. `==` and `!=` compare
  two values of the same enum. Compare only enums of the same type; anything else is `TSB003`.
- Emitted as `#[contracttype] #[derive(Clone, Debug, Eq, PartialEq)] pub enum Status { ... }`.
  Enums can be state fields (`@instance`, `@persistent`, `@temporary`), parameters, return types,
  struct fields, `Map` values and event fields; `Map` keys must stay scalar (`TSB007`).
- Enum state has no default value: reading an unset entry traps, so a `@constructor` must assign it.
- The generated Rust tests default an enum argument to its first variant and use the last variant
  as the distinct constructor argument.

## Structs

```ts
interface Profile { owner: Address; score: u32; active: bool }

@persistent profiles: Map<Address, Profile>;

me(owner: Address): u32 {
  const fallback: Profile = { owner: owner, score: 0, active: false };
  const current: Profile = this.profiles.get(owner) ?? fallback;
  if (!current.active) return 0;
  return current.score;
}
```

- **Field reads** `value.field` work on any struct value: a local, a parameter, a `Map.get(...) ?? default`
  result, or a struct state field (`this.box.count`). The emitter clones the field
  (`(current).score.clone()`), so reading never moves the struct. Nested structs (`a.b.c`) work.
- **Struct literals** `{ field: value, ... }` need a known struct type: a variable annotation,
  a return type, a `Map.set` value, or a `??` default. Every field is required; extra, missing or
  duplicate fields are `TSB017`, a wrong field type is `TSB003`.
- Fields are read-only: there is no `value.field = x`. Build a new value and `Map.set` (or assign)
  the whole struct, as the examples do.
- A contract can pass a struct parameter, store it, read it back, return it, and emit its fields in
  an event. Structs are stored as a single `#[contracttype]` value; there is no per-field storage.

## State

State lives in class fields with one storage decorator:

- `@instance` — small global metadata (one ledger entry, 64 KiB cap).
- `@persistent` — durable per-key data (entries can be archived; the compiler extends their TTL).
- `@temporary` — entries that are meant to expire.

The compiler emits `DataKey` variants in PascalCase, reads scalar fields with `unwrap_or(0)` /
`unwrap_or(false)` (or `unwrap()` for `Address`/`String`/`Symbol`), and extends TTLs: instance 7 days
(threshold 6), persistent 30 days (threshold 29), using `DAY_IN_LEDGERS = 17_280`. The instance TTL
is extended at the top of every public function that touches instance storage, so early `Err`
returns still extend it. Persistent and temporary entries are extended only when they exist
(`if __o.is_some()`): calling `extend_ttl` on a missing key traps with
`Error(Storage, MissingValue)`.

## Functions

- Every method is public and takes its parameters explicitly; the compiler adds `env: Env`.
- Return types are explicit; use `void` when nothing is returned.
- `@constructor` maps to `__constructor` and may only assign state from its parameters.
- A method containing `throw` compiles to `Result<T, ContractError>` and `throw Error.X;` compiles
  to `return Err(ContractError::X);`. Explicit `return value;` inside such a method compiles to
  `return Ok(value);`, and a `void` method that can throw ends with `Ok(())`.
- A non-`void` method must leave through `return` or `throw` on every path (the last statement is a
  `return`/`throw`, or an `if`/`else` whose branches both do); otherwise `TSB003`.
- `requireAuth()` is never inferred: if a method must authenticate a caller, it calls
  `who.requireAuth()` itself. The compiler warns (`TSB100`) when a state-writing method that takes
  an `Address` never calls it.

## Strings and Vec

- String literals: `const label: string = "board";`, comparisons `this.label == "board"`, and
  literals in `Symbol` positions (`emit(Event, { tag: "x" })`). Template literals and
  concatenation are not supported.
- `Vec<T>` literals: `const marks: Vec<u32> = [1, 2, 3];` (the expected type must be known; `[]`
  gives an empty Vec). A `Vec` state field reads as an empty Vec when unset.
- `this.items.push(x)` / `this.items.set(i, x)` on a state Vec compile to a read-modify-write block
  (read, mutate, `set` back, extend the TTL). On a local they compile to `push_back` / `set` and the
  local is emitted as `mut`. `push`/`set` need a mutable local or a state field: const locals,
  parameters and struct fields cannot be mutated (`TSB001`). `Vec.get(i)` returns an optional value
  and must be unwrapped with `??` (`TSB011`).
- Element/index argument types are checked (`TSB003`); other method names are `TSB009`. A `Vec` of
  client types is `TSB019`; `Vec<void>`, `Vec<Vec<...>>`, `Vec<Map<...>>` and `Vec` with the wrong
  arity are `TSB007`.

## Loops: for, break and continue

```ts
for (let i: u32 = 0; i < values.len(); i = i + 1) {
  if ((values.get(i) ?? 0) == 0) continue;
  if (total > 100) break;
  total = total + (values.get(i) ?? 0);
}
```

- A `for` header needs an initializer (a typed `let`/`const` or an assignment), a `bool` condition
  and an assignment update (`i = i + 1`; `i++` is not supported). The body must be a block.
- `break` and `continue` work inside `for` and `while`; outside a loop they are `TSB020`. Labels are
  not supported.
- Emitted Rust: a `for` becomes a labelled `loop` with an early-exit `break`, a labelled block
  around the body (so `continue` skips to the update) and the update at the end; `while` keeps
  plain `break`/`continue`.

## Cross-contract clients

```ts
@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  balance(owner: Address): i128;
}

@instance token: Address;

send(from: Address, amount: i128): i128 {
  from.requireAuth();
  const token: Token = clientAt(Token, this.token);
  token.transfer(from, contractAddress(), amount);
  return token.balance(contractAddress());
}
```

- `@client export interface Name { method(params): ReturnType }` declares the functions of another
  contract. Methods take plain `name: type` parameters and an explicit return type (`void` allowed);
  parameter and return types are value types (scalars, `Address`, `string`, `Symbol`, structs,
  enums); `Map` and client types are rejected (`TSB007`, `TSB019`). At least one method is required.
- A **client handle** is a local created with `clientAt(Name, address)` and declared with the client
  type: `const token: Token = clientAt(Token, this.token);`. The address may be any `Address`
  expression (a parameter, state, `contractAddress()`). Client types cannot be state fields, method
  parameters, return types, struct fields, locals without `clientAt`, or reassigned (`TSB019`).
- Call methods as `token.transfer(from, to, amount)`; argument count and types are checked against
  the interface (`TSB003`), unknown methods are `TSB002`. A `void` method is used as a statement; a
  value-returning method can be assigned or returned.
- Emitted Rust: a `#[derive(Clone)] pub struct NameClient<'a> { env: &'a Env, address: Address }`
  with `new(env, &address)` and one method per interface function that builds
  `soroban_sdk::vec![env, arg.into_val(env), ...]` and calls
  `env.invoke_contract(&self.address, &Symbol::new(env, "name"), args)`, plus a `try_<name>` that
  returns `bool` through `try_invoke_contract`. Each handle declaration
  emits `let token = TokenClient::new(&env, &(address));`.
- **Handling failures.** A plain client call uses `invoke_contract`, which panics if the callee
  returns an error or traps. Wrap the call in `tryCall(...)` to get a `bool` instead:

  ```ts
  const ok: bool = tryCall(token.transfer(from, to, amount));
  if (!ok) throw Error.TransferFailed;
  ```

  `tryCall` accepts exactly one client method call (`TSB021`) and emits the generated
  `try_<method>` on the client, built on `try_invoke_contract::<T, soroban_sdk::Error>` and
  returning `matches!(..., Ok(Ok(_)))`. The subset has no `Result` type, so `tryCall` reports
  success/failure without the callee's error value. The older
  `tokenTransfer(token, from, to, amount)` builtin still exists and is equivalent to a `transfer`
  client call.

## Enums

```ts
enum Status { Created, Paid, Shipped, Cancelled }

@instance status: Status;

@constructor
init(): void { this.status = Status.Created; }

pay(): void {
  if (this.status != Status.Created) throw Error.WrongStatus;
  this.status = Status.Paid;
}
```

- Declared with a plain `enum` (no decorator) and plain variant names. `@error enum Error` is the
  separate error enum and still requires integer values.
- A variant is referenced as `Enum.Variant` and compiles to `Enum::Variant`. `==` and `!=` compare
  two values of the same enum. Compare only enums of the same type; anything else is `TSB003`.
- Emitted as `#[contracttype] #[derive(Clone, Debug, Eq, PartialEq)] pub enum Status { ... }`.
  Enums can be state fields (`@instance`, `@persistent`, `@temporary`), parameters, return types,
  struct fields, `Map` values and event fields; `Map` keys must stay scalar (`TSB007`).
- Enum state has no default value: reading an unset entry traps, so a `@constructor` must assign it.
- The generated Rust tests default an enum argument to its first variant and use the last variant
  as the distinct constructor argument.

## Structs

```ts
interface Profile { owner: Address; score: u32; active: bool }

@persistent profiles: Map<Address, Profile>;

me(owner: Address): u32 {
  const fallback: Profile = { owner: owner, score: 0, active: false };
  const current: Profile = this.profiles.get(owner) ?? fallback;
  if (!current.active) return 0;
  return current.score;
}
```

- **Field reads** `value.field` work on any struct value: a local, a parameter, a `Map.get(...) ?? default`
  result, or a struct state field (`this.box.count`). The emitter clones the field
  (`(current).score.clone()`), so reading never moves the struct. Nested structs (`a.b.c`) work.
- **Struct literals** `{ field: value, ... }` need a known struct type: a variable annotation,
  a return type, a `Map.set` value, or a `??` default. Every field is required; extra, missing or
  duplicate fields are `TSB017`, a wrong field type is `TSB003`.
- Fields are read-only: there is no `value.field = x`. Build a new value and `Map.set` (or assign)
  the whole struct, as the examples do.
- A contract can pass a struct parameter, store it, read it back, return it, and emit its fields in
  an event. Structs are stored as a single `#[contracttype]` value; there is no per-field storage.

## Statements

Supported: `const`/`let` with a type annotation, assignments to state fields or locals, `if`/`else`
(including `else if`), `while`, `for (init; test; update)`, `break`, `continue`, `return`, `throw`,
and expression statements (calls). Not supported:
`for`, `try`/`catch`, `switch`, `do`, `async`, closures, classes, `new`, template literals, spread,
`?.`, ternaries. Object literals are allowed only as `emit(...)` payloads or as struct literals
with a known struct type.

## Expressions

Allowed: integer, boolean and string literals, array literals `[1, 2]` in `Vec<T>` positions, identifiers, `this.<field>`, struct field reads
`value.<field>`, enum variant references `Status.Paid`, `clientAt(Client, address)` in a client
handle declaration, client method calls `handle.method(...)`, `tryCall(handle.method(...))`,
`v.len()`, `v.isEmpty()`, `v.get(i)`, `v.push(x)`, `v.set(i, x)`, struct literals with a known
type, calls to the builtins below,
`this.<map>.<get|set|has>`, `addr.requireAuth()`, arithmetic `+ - * / %`, comparisons
`< <= > >= === !== == !=`, logical `&& ||`, unary `! -`, and `??` on `Map.get` results.

### Builtins

| Builtin | Meaning | Rust |
|---|---|---|
| `emit(Event, { field: value })` | Publish an event | `Event { .. }.publish(&env)` |
| `tokenTransfer(token, from, to, amount)` | SEP-41 transfer through a token contract | `TokenClient::new(&env, &token).transfer(&from, &to, &amount)` |
| `contractAddress()` | This contract's address | `env.current_contract_address()` |
| `now()` | Ledger timestamp (seconds) | `env.ledger().timestamp()` |

## Emitted Rust

Every output is a normal `soroban-sdk 30` contract: `#![no_std]`, `#[contract]`, `#[contractimpl]`,
`#[contracttype]`, `#[contracterror]`, `#[contractevent]`, plus the `Cargo.toml` (pinned
`soroban-sdk = "=30.1.0"`), `rust-toolchain.toml` (`stable` + `wasm32v1-none`) and `line-map.json`.
Addresses and strings are cloned at every non-final use so the generated code always compiles.

## Generated Rust tests

`tsoroban test` writes `src/tests.rs` (plus the `testutils` dev-dependency and a
`#[cfg(test)] mod tests;` line in `lib.rs`) and runs `cargo test` in the project. The generated
module, all behind `#[cfg(test)]` so the wasm is unchanged:

- `constructor_registers_the_contract` — registers the contract with default constructor arguments.
- `constructor_stores_state` — registers it with distinct scalar arguments and asserts that every
  state field the constructor assigned from a parameter holds the value that was passed
  (`assert_eq!` on the storage entry for scalars, `Address`, `string` and `Symbol`; `is_some()` for
  struct values, which have no `PartialEq`).
- `<fn>_accepts_default_arguments` for every exported function — registers the contract and calls
  the generated client's `try_<fn>` with default arguments. `try_*` returns contract errors and
  host traps as values instead of panicking, so the smoke tests are stable.

The tests run on the host VM: no network and no funded account. They complement, not replace, the
compiler test suite and the on-chain runs.

## Diagnostics

Format: `file:line:col TSB### message`.

| Code | Meaning |
|---|---|
| TSB001 | Unsupported syntax or construct |
| TSB002 | Unknown type, field, variant, function or identifier, a reserved enum name, or a recursive struct cycle |
| TSB003 | Numeric rule broken (floats, literal suffix/type mismatch, out of range), type mismatch (including struct literal fields), or a non-void method that can fall through |
| TSB004 | Missing type annotation (parameter, method return, local) |
| TSB005 | Identifier longer than 30 characters |
| TSB006 | `throw` problem (unknown variant, missing `@error` enum, enum not named `Error`) |
| TSB007 | `Map`/`Vec` misuse (wrong durability, non-scalar key, arity, invalid element/value type, collections in a parameter/struct/event where not allowed) |
| TSB008 | `requireAuth()` on a non-`Address` |
| TSB009 | Unsupported statement/expression/method call, field access on a non-struct, or an object literal with no known struct type |
| TSB010 | Missing or duplicate `@contract` class |
| TSB011 | Optional value used without `??` (or `??` applied to a non-optional) |
| TSB012 | `emit` mismatch (unknown event, missing/extra/duplicate field, wrong field type) |
| TSB013 | `throw` or `requireAuth()` inside a `@constructor` |
| TSB014 | State read inside a `@constructor` |
| TSB015 | Duplicate name (type, field, method, parameter, local, variant) |
| TSB016 | Invalid `@error` value (missing, zero, duplicate, non-integer) |
| TSB017 | Struct literal problem (missing field, unknown field, duplicate field) |
| TSB018 | User enum problem (empty enum, or a variant written with a value) |
| TSB019 | Cross-contract client problem (client type outside a handle, handle without `clientAt`, reassigned handle, empty client interface, client in a `Vec` or struct) |
| TSB020 | Loop control problem (`break`/`continue` outside a loop) |
| TSB021 | `tryCall` misuse (not a single client method call on a handle) |
| TSB100 | Warning: state-writing method with an `Address` parameter never calls `requireAuth()` |

## Examples

- `examples/counter/counter.ts` — `@instance` state, one `increment`.
- `examples/token/token.ts` — `@persistent` balances `Map`, an `@error` enum, `emit`, `requireAuth`.
- `examples/escrow/escrow.ts` — `tokenTransfer` cross-contract call, deadline (`now()`), `refund`.
- `examples/registry/registry.ts` — structs in a `Map` (field reads and literals), `Map.has`,
  `while`, `else if`, `@temporary` state and events.
- `examples/order/order.ts` — a user `enum Status` as state, struct field, event field and return
  type; `==`/`!=` on enums driving the state machine.
- `examples/vault/vault.ts` — a `@client interface Token` compiled into `TokenClient`;
  `clientAt(Token, this.token)` handle used for `transfer` and `balance` calls.
- `examples/notes/notes.ts` — string literals, `Vec<T>` state and locals (literals, `push`, `set`,
  `get ?? default`, `len`), `for` loops with `break`/`continue`, and `tryCall` around a token
  transfer so a failed call becomes `Error.TransferFailed`.

## CLI

```bash
tsoroban check <file.ts>                       # validate, print diagnostics, "ok"
tsoroban build <file.ts> [--out dir]           # emit Rust, build the wasm, print wasm path/size/sha256
tsoroban deploy <file.ts> --network <net> --source <identity> [--alias name] [-- <ctor args>]
tsoroban build <file.ts> --print-rust          # also print the generated Rust
tsoroban test <file.ts> [--out dir]            # generate the host tests and run cargo test
tsoroban mcp                                   # run the MCP server over stdio for AI agents
```

Exit codes: `0` success, `1` diagnostics or tool failure (message on stderr), `2` usage error.
`deploy` requires `--network` (`testnet`, `mainnet`, `futurenet`, `localnet`) and `--source`; the
constructor arguments go after `--`, exactly like `stellar contract deploy`.
