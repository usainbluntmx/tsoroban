# The tsoroban language (v0)

`tsoroban` compiles one TypeScript file into one Soroban contract. This page documents the subset
that the compiler accepts, the Rust it emits, and the diagnostics it reports. Everything here is
enforced by the test suite.

## File shape

A contract file has exactly one `@contract class`, any number of `@error enum` (at most one),
plain `enum` declarations (unit user enums), `@union interface` declarations (payload enums),
`@event interface` declarations, plain `interface`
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
| `u32`, `u64`, `i64`, `i128` | Integers only. `u32` uses plain literals (`42`); the wider types use bigint literals (`42n`). Floats are rejected. Literals are range-checked with any unary `-` applied, so `i64::MIN` (`-9223372036854775808n`) and `i128::MIN` are valid while out-of-range literals are `TSB003`; unsigned types reject negative literals. |
| `bool` | `true` / `false` |
| `Address` | Accounts (`G...`) and contracts (`C...`). `addr.requireAuth()` is the only auth primitive. |
| `MuxedAddress` | An address that may carry a `u64` id (`M...`), as SEP-41 `transfer` takes. Only as a contract method parameter: use `to.address()` (the `Address`) and `to.id()` (optional, unwrap it with `??` or pass it to an optional event field). Callers can pass a plain `Address`. |
| `string`, `Symbol` | Soroban `String` and `Symbol`. String literals (`"text"`) become `String::from_str`; the same literal in a `Symbol` position becomes `Symbol::new`. |
| `Map<K, V>` | Only as a `@persistent` state field. One ledger entry per key. `K` is a scalar or a struct whose fields are all scalar ([composite keys](#composite-map-keys)). Methods: `get(k)` (must be unwrapped with `??`), `set(k, v)`, `has(k)`. |
| `Vec<T>` | Soroban `Vec`: state field (any durability), local, parameter, return type, struct field, `Map` value. `T` is a value type (no `void`, no nested `Vec`, no `Map`, no client type). Literals: `[1, 2, 3]` where a `Vec<T>` is expected. Methods: `len()`, `isEmpty()`, `get(i)` (optional, unwrap with `??`), `push(x)` and `set(i, x)` (mutable local or state field). |
| `enum` | Unit-only `#[contracttype]` enum (`enum Status { Created, Paid }`). No explicit values (the `@error` enum is separate). Values are `Status.Paid`; `==` and `!=` work. Usable as state, parameter, return, struct field, `Map` value and event field; not as a `Map` key. |
| `@union interface` | Payload enum (tagged union). `Name: void` is a unit variant; `Name(field: Type): void` is a variant that carries data. Read the payload with a `switch`. Emits `#[contracttype]` with tuple variants. |
| `Result<T>` | Built-in result of `tryCall(handle.method(...))`. Only valid as the type of a **local variable** initialized by `tryCall`; `T` is the client method's return type, or `void` for a method that returns nothing (`Result<void>`). Consumed with `switch` (`Result.Ok` / `Result.Ok(v)` and `Result.Err(err)`). Compiles to `Result<T, soroban_sdk::InvokeError>`. Cannot be stored in state, returned, passed as a parameter, or put in structs/events/`Map`/`Vec` (`TSB023`). |
| `InvokeError` | Built-in error of a cross-contract call, carried by `Result.Err`. Only valid as the binding of `case Result.Err(err)`; switch on it with `InvokeError.Contract(code)` (`code: u32`, the callee's contract error code) and `InvokeError.Abort` (the callee trapped or the host call failed). Compiles to `soroban_sdk::InvokeError`. |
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
- `isEmpty()` compiles to `is_empty()` on state, local and parameter Vecs. `[]` in a `Vec<T>`
  position emits a typed empty Vec, so `this.list = []`, `this.map.set(k, [])` and a constructor
  assignment all compile.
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
- `for...of` iterates a `Vec<T>` by value: `for (const item of values) { ... }`. The loop
  variable takes its type from the Vec element (`Note`, `string`, `u32`, …), is scoped to the loop
  (using it afterwards is `TSB002`), cannot reuse an existing local name (`TSB015`) and is
  read-only for `const` / assignable for `let`. The iterable must be a `Vec<T>` (`TSB003`
  otherwise; a `Map` state field cannot be iterated at all, `TSB009`). `break`/`continue` work as
  in any loop. Emitted Rust: `'tsoroban_for_N: for item in (vec).iter() { ... }` (with `mut` when
  the binding is reassigned); non-`Copy` elements are cloned at use like other owned locals.
- `break` and `continue` work inside `for`, `for...of` and `while`; outside a loop they are
  `TSB020`. Labels are not supported.
- Emitted Rust: a `for` becomes a labelled `loop` with an early-exit `break`, a labelled block
  around the body (so `continue` skips to the update) and the update at the end; `while` keeps
  plain `break`/`continue`.

## Cross-contract clients

```ts
@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  // @view: marks a read-only call (allowed inside @view methods)
  balance(owner: Address): i128;
}
```

TypeScript does not allow decorators on interface members, so a read-only client method is marked
with `// @view` or `// @view: ...` (or a single-line `/** @view */`) on the line **immediately
before** the method, alone on that line. Any other comment mentioning `@view` is not a marker: it
gets the `TSB102` warning and the method stays a normal call. Unmarked methods cannot be called
from a `@view` contract method (`TSB028`) and passing them `contractAddress()` or an unknown-origin
Address counts as moving the contract's own funds.

```ts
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
  returns an error or traps. Wrap the call in `tryCall(...)` to get a typed `Result`:

  ```ts
  const res: Result<void> = tryCall(token.transfer(from, to, amount));
  switch (res) {
    case Result.Ok:
      return true;
    case Result.Err(err):
      switch (err) {
        case InvokeError.Contract(code):
          if (code == 2) throw Error.TransferFailed; // the callee's error #2
          throw Error.BadAmount;
        case InvokeError.Abort:
          throw Error.CallAborted;
      }
  }
  ```

  `tryCall` accepts exactly one client method call (`TSB021`). The result type is `Result<T>`
  where `T` is the client method's return type (`Result<void>` for a `void` method;
  `Result<i128>` for `balance`). A `Result<T>` variable must be initialized by `tryCall`
  (`TSB023` otherwise) and can only live in a local variable. `switch` over a `Result<T>` needs
  `case Result.Ok` (no binding when `T` is `void`; `case Result.Ok(value)` binds `value: T`
  otherwise) and `case Result.Err(err)` (binds `err: InvokeError`), or `default`. `switch` over
  an `InvokeError` uses `case InvokeError.Contract(code)` (`code: u32`) and
  `case InvokeError.Abort`. Bindings can be `_` to ignore a payload. The wildcard `_` also works
  for enum and `@union` payload bindings (`case Command.Add(_, amount):`).
  When every failure should map to a single error variant, `unwrapCall(result, Error.X)` is
  the short form: `const amount: i128 = unwrapCall(res, Error.TransferFailed);` returns the `Ok`
  value (or nothing for `Result<void>`) and compiles `Err(_)` into `return Err(ContractError::X)`,
  so the enclosing method returns `Result` (a `@constructor` cannot use it, `TSB013`). Bad uses
  (not a `Result`, second argument not `Error.Variant`, unknown variant, missing `@error` enum)
  are `TSB024`/`TSB006`. Emitted Rust: `match res { Ok(value) => value, Err(_) => return Err(ContractError::X) }`.

  Emitted Rust: the client gains `try_<method>(...) -> Result<T, soroban_sdk::InvokeError>`
  built on `try_invoke_contract::<T, soroban_sdk::InvokeError>` (callee contract error and host
  failure both become `Err(InvokeError::Contract(code) | Abort)`; a value that does not convert
  to `T` is `Abort`); a local is `let res: Result<T, soroban_sdk::InvokeError> = handle.try_method(...)`
  and `switch` is a plain Rust `match` with `Ok`/`Err` and `soroban_sdk::InvokeError::{Contract, Abort}`
  patterns. The older `tokenTransfer(token, from, to, amount)` builtin still exists and is
  equivalent to a `transfer` client call.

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
  struct fields, `Map` values and event fields, but not `Map` keys (`TSB007`).
- Enum state has no default value: reading an unset entry traps, so a `@constructor` must assign it.
- The generated Rust tests default an enum argument to its first variant (for `@union` without unit
  variants, its first payload variant with default field values) and use the last unit variant as
  the distinct constructor argument.

## Payload enums (`@union`) and `switch`

```ts
@union
export interface Command {
  Pause: void;
  Rename(name: string): void;
  Add(owner: Address, amount: i128): void;
}

apply(command: Command): u32 {
  let result: u32 = 0;
  switch (command) {
    case Command.Pause:
      this.paused = true;
      result = 1;
    case Command.Rename(newName):
      this.name = newName;
      result = 2;
    case Command.Add(who, amount):
      this.total = this.total + amount;
      result = 3;
  }
  return result;
}
```

- Declared with `@union` on an `interface`: `Name: void` is a unit variant, `Name(field: Type): void`
  is a payload variant (at least one member, `TSB018` if empty; duplicate variants or fields are
  `TSB015`). The interface return type must be `void`. Payload fields must be value types: no `Map`
  (`TSB007`), no void, no client type (`TSB019`), and no recursive cycles through structs/enums
  (`TSB002`).
- Emitted as a `#[contracttype]` enum with **tuple variants**: `Pause,` and `Rename(String),`,
  `Add(Address, i128),` — Soroban `#[contracttype]` does not support named fields in variants, so
  the order of `Name(a, b)` is the field order. Payload enums work as state, parameters, returns,
  struct fields, `Map` values and event fields; `==`/`!=` work.
- `switch (value) { ... }` on an enum or `@union` value is a **match**, not a JS fallthrough switch:
  cases never fall through and every case has its own scope. A case label is `Enum.Variant` (unit)
  or `Enum.Variant(a, b)` (payload; the names become local bindings of the payload field types, in
  order). Each case needs the exact binding count (`TSB022`); binding names must be fresh in the
  function (`TSB015`); they are visible only inside that case. Write `_` to ignore a payload
  value (`case Command.Add(_, amount):`).
- The selector must be an enum or `@union` type (`TSB022` otherwise, including numbers and
  strings); case labels must belong to the selector's enum (`TSB003`), the variant must exist
  (`TSB002`), and a variant cannot appear twice (`TSB015`).
- Exhaustiveness: a `switch` needs either a `default:` clause (must be last and unique) or a case for
  every variant; otherwise `TSB022` lists the missing variants. An exhaustive `switch` whose cases
  all leave the function counts as returning, so a non-`void` method can end with it.
- Do **not** write `break`: cases never fall through, so a `break` directly inside a case is
  `TSB020` ("switch cases do not fall through"). `break`/`continue` inside a loop nested in a case
  apply to that loop.
- Emitted Rust: `match <selector> { Command::Pause => { ... } Command::Add(who, amount) => { ... }
  _ => { ... } }` (no `_` arm when exhaustive). The selector is cloned when used later; payload
  bindings are cloned at use like any other owned local, and copied scalars are used directly.
- The generated Rust tests build a payload enum value from its first unit variant (or construct its
  first payload variant with default field values when there is no unit variant).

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

### Composite Map keys

A `Map` takes a struct as its key when every field is a scalar. Each different combination of field
values is its own ledger entry:

```ts
interface AllowanceKey { owner: Address; spender: Address }

@persistent allowances: Map<AllowanceKey, i128>;

allowance(from: Address, spender: Address): i128 {
  return this.allowances.get({ owner: from, spender: spender }) ?? 0n;
}
```

- The key can be a struct literal, a local or a parameter; `get`, `set` and `has` work as with any
  other key.
- The network rejects ledger keys over 250 bytes, and the field names count. Two `Address` fields
  fit; three do not with names of ordinary length. When the fixed part of the key is already over
  the limit, `check` reports `TSB007`. Text the caller chooses (`string`, `Symbol`) adds to that
  size at run time.
- Fields that are structs, enums, `Vec` or `Map` are `TSB007`.

## Events

An `@event` interface compiles to `#[contractevent]`: `Address` and `Symbol` fields are topics, the
rest go in the data map under their own names, and the event name in snake_case is the first topic.
A number, `bool` or `string` field can be optional:

```ts
@event
export interface Transfer { from: Address; to: Address; amount: i128; to_muxed_id?: u64 }

transfer(from: Address, to: MuxedAddress, amount: i128): void {
  // ...
  emit(Transfer, { from: from, to: to.address(), amount: amount, to_muxed_id: to.id() });
}
```

- An optional field can be left out of `emit`; its entry is then absent from the data map. A value
  is published as it is, and `to.id()` passes through whether it is there or not.
- Topics are always present, so an optional `Address` or `Symbol` field is `TSB012`. Optional
  members exist only in `@event` interfaces (`TSB001` elsewhere).

## State

State lives in class fields with one storage decorator:

- `@instance` — small global metadata (one ledger entry, 64 KiB cap).
- `@persistent` — durable per-key data (entries can be archived; the compiler extends their TTL).
- `@temporary` — entries that are meant to expire.

The compiler emits `DataKey` variants in PascalCase, reads scalar fields with `unwrap_or(0)` /
`unwrap_or(false)` (or `unwrap()` for `Address`/`String`/`Symbol`), and extends TTLs: instance 7 days
(threshold 6), persistent 30 days (threshold 29), using `DAY_IN_LEDGERS = 17_280`. The instance TTL
is extended at the top of every public function that touches instance storage. A call that returns
`Err` or traps extends nothing, because the host rolls back its changes. Persistent entries are extended on reads and writes, only when they exist
(`if __o.is_some()`): calling `extend_ttl` on a missing key traps with
`Error(Storage, MissingValue)`. `@temporary` entries are extended on writes only — reading one does
not renew it; for security expiry store a deadline and compare it with `now()` or
`ledgerSequence()`. TTL constants
(and `DAY_IN_LEDGERS`) are emitted only when a generated body really references them.

## Functions

- Every method is public and takes its parameters explicitly; the compiler adds `env: Env`.
- Return types are explicit; use `void` when nothing is returned.
- `@constructor` maps to `__constructor` and may only assign state from its parameters.
- A method containing `throw` compiles to `Result<T, ContractError>` and `throw Error.X;` compiles
  to `return Err(ContractError::X);`. Explicit `return value;` inside such a method compiles to
  `return Ok(value);`, and a `void` method that can throw ends with `Ok(())`.
- A non-`void` method must leave through `return` or `throw` on every path (the last statement is a
  `return`/`throw`, an `if`/`else` whose branches both do, or an exhaustive `switch` (or one with
  `default`) whose cases all do); otherwise `TSB003`.
- `requireAuth()` is never inferred: if a method must authenticate a caller, it calls
  `who.requireAuth()` itself. `TSB100` is path-sensitive: it warns when a path that completes
  normally (an early `return` or the end of the method) reaches a state write, `Map.set`/`Vec`
  push, `tokenTransfer`, client call or `tryCall` before `requireAuth()` ran on that path; a
  `throw` path reverts and an early `return` without effects is fine.
  - `@view` marks a read-only method: writing this contract's state, calling `tokenTransfer`, or
    calling a `@client` method not marked read-only (see Clients) is the `TSB028` **error**. It is a
    local promise, not "no external effects": client calls marked with `// @view` on the line
    immediately above are allowed and the callee is trusted by that marker. Comments that mention
    `@view` in any other form or position are not markers (`TSB102` warning).
  - `@public` marks an intentionally open method and silences `TSB100`/`TSB101`, **except** that
    moving the contract's own funds (`tokenTransfer` or a non-view `@client` call that receives
    `contractAddress()`, an unknown origin such as a state/struct field or Vec element) still warns.
    Unknown origins are conservative; Address parameters, `for...of` bindings over
    `Vec<Address>` and `switch` payload bindings are unknown origins too (a caller can pass
    `contractAddress()`), and a `@client` call carrying `contractAddress()` inside a struct/Vec
    literal or a local counts as own funds. Guards `if (x == contractAddress()) ...` and
    `if (x != contractAddress()) { ... }` refine the branch (`continue` counts as leaving the
    guarded path), or require auth.
  - `TSB101` is an advisory warning: an `Address` parameter is authorized without a real guard
    (comparing with state, directly or via a local alias, and rejecting on mismatch or guarding the
    write) and a scalar state field is written (without also keying a `Map` write by it); it never
    blocks mainnet or the MCP gate.
  - `TSB103` is the security gate for payouts of the contract's own funds. The method authorizes
    someone (`requireAuth()`) and a `tokenTransfer` from `contractAddress()` (or a non-view
    `@client` call that pays with our address) leaves on a path where no address stored in the
    contract vouched for it. A path is vouched when at least one of these holds there: a stored
    address signed (`this.owner.requireAuth()`) and the method did not overwrite that field first;
    the signer was compared with a state address and rejected on mismatch (`if (who !=
    this.owner) throw ...`); the signer has a stored balance that is checked and debited for the
    same address, on the same path and before the payout (`this.bal.get(who) ?? 0n` compared
    with the amount, then `this.bal.set(who, ...)`; a debit inside one branch of an `if`, on
    another key, or after the transfer does not count, and writing the balance back unchanged or
    increased is not a debit; the value written is not compared with the balance read (a constant
    `this.bal.set(who, 1000000n)` still counts as a debit). Comparing with a remainder
    (`r = b - x; if (r < 0n) throw ...`) is the same check, and adding to the balance (`b + x`,
    also through a local) is not a debit. Vacuous comparisons do not count: `b >= 0n`, `b >= -x`,
    or `Map.has` on a numeric `Map`; the same rules apply to a balance stored in a struct field
    of a `Map<Address, Struct>` (every `i128`/`u128` field is a balance, and `Map.has` on such a
    map does not vouch)); or the signer is in a state `Map` whitelist the path checks (`Map.has`
    or `Map.get(...) ?? false` on a `Map<Address, bool>`, a comparison stored in a boolean local
    — including the negated form `const bad = who != this.owner; if (bad) throw ...` — or a
    whitelist search loop). A `@public` method that lets any caller overwrite a field other
    methods trust for a payout gets an advisory `TSB101` (`// @allow TSB101: reason` opts out);
    this follows copies (`this.owner = this.pend` warns on whoever can write `this.pend`). That
    covers the normal vault/staking withdraw, an owner payout and a whitelisted claim. Everything
    else warns: signing a value that came from a parameter, a struct field, a `Vec` element or a
    `switch` binding; paying a parameter as the source; paying from a state field that holds
    `contractAddress()`; a guard that only covers one branch; or comparing against state the
    method just overwrote. For `@client` calls the payer is argument 0 of `transfer`, `burn` and
    `approve`, argument 1 of `transfer_from`/`burn_from`, or any call with `contractAddress()` in
    its first argument. `@public` does **not** silence it (like the `TSB100` own-funds case) and
    it blocks mainnet deploys and the MCP tools (`--allow-warnings` overrides).
  - `// @allow TSB103: reason` (or `TSB101`), alone on the line immediately above a method,
    suppresses that warning for that method only; the reason is required (free text — it is what
    an auditor reads). Use it when a payout is intentional and the heuristic cannot see the
    stored entitlement. `TSB100` cannot be allowed this way. A comment that mentions `@allow`
    without being a valid marker (missing reason, a blank line or another comment between it and
    the method, `/* ... */`, a code other than `TSB101`/`TSB103`) is ignored and gets **TSB102**,
    and so does an `@allow` whose method no longer has that warning, nor one between a decorator
    and its method or above the class.
  - `--deny-warnings` on `build`/`deploy` makes all warnings fatal; mainnet deploys and the MCP
    tools deny `TSB100`/`TSB103` by default (`deploy --allow-warnings` overrides).
- **`switch` is not a JavaScript switch**: cases do not fall through, `break` is rejected
  (`TSB020`), bindings are fresh per case and the match must be exhaustive (`TSB022`). The same
  source would mean something different to `tsc`/Node; read it as a match expression.

## Statements

Variables are block-scoped: a `const`/`let` declared inside an `if`/`while`/`for`/`for...of` or a
`switch` arm is not visible after it, sibling blocks may declare the same name (each gets a
distinct Rust local, `q`, `q_2`, ...), and shadowing an outer name is rejected (`TSB015`).
Supported: `const`/`let` with a type annotation, assignments to state fields or locals, `if`/`else`
(including `else if`), `while`, `for (init; test; update)`, `for...of` over a `Vec`, `break`,
`continue`, `switch` on enums (match semantics, see above), `return`, `throw`, and expression
statements (calls). Not supported: `for...in`, `try`/`catch`, `do`, `async`, closures, classes,
`new`, template literals, spread, `?.`, ternaries. Object literals are allowed only as `emit(...)` payloads or as struct literals
with a known struct type.

## Expressions

Allowed: integer, boolean and string literals, array literals `[1, 2]` in `Vec<T>` positions, identifiers, `this.<field>`, struct field reads
`value.<field>`, enum variant references `Status.Paid`, `clientAt(Client, address)` in a client
handle declaration, client method calls `handle.method(...)`, `tryCall(handle.method(...))`,
`v.len()`, `v.isEmpty()`, `v.get(i)`, `v.push(x)`, `v.set(i, x)`, struct literals with a known
type, calls to the builtins below,
`this.<map>.<get|set|has>`, `addr.requireAuth()`, arithmetic `+ - * / %`, comparisons
`< <= > >= === !== == !=`, logical `&& ||`, unary `! -`, and `??` on `Map.get` / `Vec.get` / `MuxedAddress.id` results.

- **`??` evaluates the fallback only when the value is missing** (`None`), like TypeScript's
  nullish coalescing: `this.prices.get(k) ?? oracle.fetch(k)` does not call the oracle when the
  price exists, and `v.get(i) ?? (10 / x)` does not divide when the element exists. The emitter
  uses `{ let __f = ...; match __f { Some(__x) => __x, None => ... } }` for fallbacks that are
  calls, arithmetic, unary expressions or state reads, and the shorter `unwrap_or(...)` for plain
  leaves (literals, locals, parameters). The old eager `unwrap_or` ran the fallback every time.
  A chained `a ?? b ?? c` is accepted when `b` is itself optional (`Map.get` or `Vec.get`): it
  reads left to right lazily and the outer fallback only runs when both are missing.

### Builtins

| Builtin | Meaning | Rust |
|---|---|---|
| `emit(Event, { field: value })` | Publish an event | `Event { .. }.publish(&env)` |
| `tokenTransfer(token, from, to, amount)` | SEP-41 transfer through a token contract | `TokenClient::new(&env, &token).transfer(&from, &to, &amount)` |
| `contractAddress()` | This contract's address | `env.current_contract_address()` |
| `now()` | Ledger timestamp (seconds) | `env.ledger().timestamp()` |
| `ledgerSequence()` | Current ledger number (`u32`) | `env.ledger().sequence()` |

## Emitted Rust

Every output is a normal `soroban-sdk 30` contract: `#![no_std]`, `#[contract]`, `#[contractimpl]`,
`#[contracttype]`, `#[contracterror]`, `#[contractevent]`, plus the `Cargo.toml` (pinned
`soroban-sdk = "=30.1.0"`), `Cargo.lock` (pinned to the verified dependency versions),
`rust-toolchain.toml` (Rust 1.101.0 + `wasm32v1-none`) and `line-map.json`. Every example compiles
with `cargo rustc -- -D warnings` (`bash scripts/warnings-check.sh`).

How the emitter keeps the Rust clean:

- **Minimal parentheses.** Binary operators use a precedence table and add parentheses only when
  the child binds weaker (or, on the right side, equally strong), so `a + b * c` stays flat while
  `a - (b - c)` and `(a + b) * c` keep their grouping. `if`/`while` conditions and `return` values
  are not wrapped; `!(x == 0)` keeps the parentheses `!` needs.
- **Borrows instead of clones.** `requireAuth()` receivers, client-call and `tokenTransfer`
  arguments, `tryCall` arguments, `Map.set` values and state assignments are emitted as
  `&name` / method receivers on a borrowed place; `for...of` iterates `vec.iter()` by reference.
  `Symbol` is `Clone` (not `Copy`) in `soroban-sdk`, so it is tracked like `Address`/`string`.
- **Place chains.** Struct field reads are emitted as a borrow chain (`p.text.clone()`,
  `o.inner.n`) and only non-`Copy` fields get `.clone()` (`u32`/`u64`/`i64`/`i128`/`bool` are
  `Copy`).
- **Clones only when needed.** A non-`Copy` local is cloned at a use when another use (move or
  borrow) follows; borrowed uses consume that pending count, so borrows after a move stay valid.
  Inside a `while`/`for`/`for...of` loop, a value declared outside the loop is cloned on every
  value use (the body repeats); values declared inside the loop move normally.
- **Comparisons are non-associative.** A comparison used as an operand of another comparison is
  parenthesized (`(a < b) == c`), which Rust requires.
- **Structs and enums** both derive `Clone, Debug, Eq, PartialEq`; payload enums use tuple variants.
- **Blocks without redundant parentheses.** State reads and `Map.get(...) ?? default` emit block
  expressions `{ let __k = ...; ... }` without wrapping parentheses; parentheses are added only
  where a block is a receiver or operand (e.g. `({ ... }).len()`, `cur + ({ ... })`).
- **Labels only when used.** A `for` gets a label only if its body breaks/continues on that loop,
  its step block only when it uses `continue`; `while` and `for...of` use plain control flow.
- **Documented crate-level allows.** `#![allow(non_snake_case)]` (TypeScript names),
  `#![allow(unused_assignments)]` and `#![allow(unused_variables)]` (TypeScript requires
  initializers and does not reject unused names). Nothing else is suppressed; `docs/security.md`
  explains the model.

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
  host traps as values instead of panicking, so the smoke tests are stable. Its result is not
  asserted (the behavior tests below cover the deterministic cases).
- `<fn>_rejects_default_arguments` — when a static pass over the AST (`static-eval.ts`) with the
  default arguments and the state built by the default constructor proves that the method throws
  a specific contract error (for example a zero-amount guard). It asserts
  `matches!(result, Err(Ok(crate::ContractError::Variant)))`; the pass aborts on unknown
  branches, loops, switches, external calls or unknown origins, so it never guesses.
- `<fn>_returns_default_value` — when the default call is provably a concrete value or a
  success: scalars, strings, unit enum variants and structs (`assert_eq!` through the client
  method), `Ok(Ok(value))` matched for methods that throw (they return `Result`), and
  `Ok(Ok(()))` for a void method that throws and falls through. `Vec` and `Address` returns are
  not asserted yet. The simulator clones values like the language does
  (local `Vec` copies) and drops a case when its simulated path could trap on the host
  (overflow/underflow, division by zero, `Vec.set` out of range, reading an unset non-default
  state field, `requireAuth()` twice in one call), so it never emits an assertion for an aborting
  path. Arithmetic overflow/underflow and division/modulo by zero trap at runtime (the release
  profile keeps `overflow-checks = true`), including constant-folded expressions such as
  `3 - 8` or `5 % 0`; the emitted crate allows rustc's constant-overflow and unconditional-panic
  lints so those compile and trap instead of failing the build.
- `<fn>_rejects_arguments_<n>` and `<fn>_returns_value_<n>` — for each parameter that accepts a
  non-default value (1 for integers, `true` for booleans, `"t"` for strings, the next unit enum
  variant, every struct field bumped), the method is simulated again with only that parameter
  changed and the rest at their defaults, plus one vector with every alternate combined when at
  least two parameters have one. Each case is independent: a default call that traps drops only
  the default case (`return x - 1` still gets `x = 1` → `0u32`). Test names are numbered per
  method and the assertion message lists the arguments.
- `<fn>_without_auth_is_rejected` — only when every path that returns, throws or falls through
  calls `requireAuth()` before exiting (computed by the flow analysis, not just the first
  statement). It registers the contract, does **not** call `mock_all_auths()`, invokes `try_<fn>`
  with default arguments and asserts the host rejects it. When the method can throw
  (`returnsResult`), it asserts `matches!(result, Err(Err(_)))` so a contract error does not count
  as rejection; without `throw` it asserts `result.is_err()`, because the SDK reports missing auth
  as `Err(Ok(Error(Context, InvalidAction)))` in that case. Methods that can throw before
  `requireAuth()` with default arguments (for example `escrow.fund`/`escrow.refund`) are skipped,
  and a method that fails for another reason before `requireAuth()` with defaults can pass the
  mutation check even with auth stripped.

The tests run on the host VM: no network and no funded account. They complement, not replace, the
compiler test suite and the on-chain runs.

## Diagnostics

Format: `file:line:col TSB### message`.

| Code | Meaning |
|---|---|
| TSB001 | Unsupported syntax or construct |
| TSB002 | Unknown type, field, variant, function or identifier, a reserved enum or type name (`String`, `Symbol`, `Address`, `MuxedAddress`, `Vec`, `TokenClient`, `IntoVal`, `Val`, ...), or a recursive struct/union cycle |
| TSB003 | Numeric rule broken (floats, literal suffix/type mismatch, out of range), type mismatch (including struct literal fields), or a non-void method that can fall through |
| TSB004 | Missing type annotation (parameter, method return, local) |
| TSB005 | Identifier longer than 30 characters |
| TSB006 | `throw` problem (unknown variant, missing `@error` enum, enum not named `Error`) |
| TSB007 | `Map`/`Vec` misuse (wrong durability, a key that is not a scalar or a struct of scalars, a struct key over the ledger key limit, arity, invalid element/value type, `Map` in a union payload, collections in a parameter/struct/event where not allowed) |
| TSB008 | `requireAuth()` on a non-`Address` |
| TSB009 | Unsupported statement/expression/method call, field access on a non-struct, or an object literal with no known struct type |
| TSB010 | Missing or duplicate `@contract` class |
| TSB011 | Optional value used without `??` (or `??` applied to a non-optional) |
| TSB012 | `emit` mismatch (unknown event, missing/extra/duplicate field, wrong field type, optional topic) |
| TSB013 | `throw` or `requireAuth()` inside a `@constructor` |
| TSB014 | State read inside a `@constructor` |
| TSB015 | Duplicate name (type, field, method, parameter, local, variant) |
| TSB016 | Invalid `@error` value (missing, zero, duplicate, non-integer) |
| TSB017 | Struct literal problem (missing field, unknown field, duplicate field) |
| TSB018 | User enum / `@union` problem (empty enum or union, or a variant written with a value) |
| TSB019 | Cross-contract client problem (client type outside a handle, handle without `clientAt`, reassigned handle, empty client interface, client in a `Vec` or struct) |
| TSB020 | Loop control problem (`break`/`continue` outside a loop, or `break` directly inside a `switch` case) |
| TSB021 | `tryCall` misuse (not a single client method call on a handle) |
| TSB022 | `switch` problem (non-enum selector, non-exhaustive cases, `default` not last, wrong case labels or payload bindings) |
| TSB023 | `Result` problem (`Result<T>` outside a local produced by `tryCall`, malformed `Result`/`InvokeError` use, non-`tryCall` initializer, `Result`/`InvokeError` stored in data) |
| TSB024 | `unwrapCall` problem (wrong arity, first argument not a `Result<T>`, second argument not `Error.Variant`) |
| TSB025 | TypeScript syntax error (`TS1005`, `TS1128`, ...) — the file is not valid TypeScript |
| TSB026 | Reserved or conflicting name (not a Rust identifier, a Rust keyword, a name starting with `__` such as the compiler's `__k`/`__o`/`__v` temporaries, `None`/`Some`/`Ok`/`Err`, `env`/`DataKey`/`ContractError`/`Env`, a name equal to the contract or to a declared type, a generated `<Client>Client` struct, a method named `new` or a method `try_<m>` when `m` also exists — they collide with the SDK client's constructor and `try_` wrapper) |
| TSB027 | Invalid `Symbol` literal (not 1-32 characters from `a-z`, `A-Z`, `0-9`, `_`) |
| TSB028 | `@view` method writes state, calls `tokenTransfer`, or calls a `@client` method not marked `// @view` |
| TSB100 | Warning: missing or path-dependent `requireAuth()` (an early `return`, branch or loop can reach an effect without it; own funds include `@client` calls receiving `contractAddress()`/unknown origins) |
| TSB101 | Warning (advisory): authorizes an `Address` parameter without a real guard against state and writes a scalar state field |
| TSB102 | Warning: a marker comment is not valid — a `@client` method comment mentions `@view` but is not a valid marker (`// @view` / `// @view: ...` / `/** @view */` on the immediately preceding line), or a contract method has an `// @allow TSB101|TSB103` that is misplaced, missing its reason, uses another code or is no longer needed; the comment is ignored |
| TSB103 | Warning (security gate): sends the contract's own funds (`tokenTransfer`/non-view `@client` call from `contractAddress()`) after authorizing an address that no stored owner, guard, debited balance or whitelist vouched for on every path; not silenced by `@public` (a `// @allow TSB103: reason` above the method opts out), blocks mainnet and the MCP tools |

## Examples

- `examples/counter/counter.ts` — `@instance` state, one `increment`.
- `examples/token/token.ts` — `@persistent` balances `Map`, an `@error` enum, `emit`, `requireAuth`.
- `examples/escrow/escrow.ts` — `tokenTransfer` cross-contract call, deadline (`now()`), `refund`
  (seller before the deadline, buyer from the deadline on), `InvalidAmount` on a non-positive
  amount, and instance fields read once into locals.
- `examples/registry/registry.ts` — structs in a `Map` (field reads and literals), `Map.has`,
  `register` and `bump` both clamp the score at 100, `deactivate`/re-`register`, `while`, `else if`,
  `@temporary` state and events.
- `examples/order/order.ts` — a user `enum Status` as state, struct field, event field and return
  type; `==`/`!=` on enums driving the state machine.
- `examples/vault/vault.ts` — a `@client interface Token` compiled into `TokenClient`;
  `clientAt(Token, this.token)` handle used for `transfer` and `balance` calls.
- `examples/notes/notes.ts` — string literals, `Vec<T>` state and locals (literals, `push`, `set`,
  pure `hasNote` view, authenticated `pin`),
  `get ?? default`, `len`), `for` with `break` and `for...of` with `continue`, and typed `tryCall`
  results: `pay` switches over `Result<void>` and `InvokeError`, mapping the token's error `code`
  (#2 → `TransferFailed`, anything else → `BadAmount`) and `Abort` → `CallAborted`;
  `reportedBalance` switches over `Result<i128>` with `Result.Ok(amount)`; `trustedBalance` uses
  `unwrapCall(res, Error.CallAborted)`.
- `examples/board/board.ts` — a `@union` payload enum `Command` (`Pause`, `Rename(name)`,
  `Add(owner, amount)`) read with an exhaustive `switch` that binds payload fields, plus a second
  `switch` whose cases all return; the command travels through an event.
- `examples/staking/staking.ts` — a staking pool: a struct balance in a `Map` (`Stake { amount,
  since }`), `now()`-based reward periods (`elapsed < this.period`), a `@view` getter pair and a
  cross-contract payout whose voucher is the staker's own checked and debited balance (TSB103).
  The constructor cannot throw, so `reward <= 0` and `period == 0` are rejected on the first
  `claim`. Rewards are paid from a separate pool (`fundRewards` → `this.rewards`, `claim` debits
  it or fails with `RewardsExhausted`), never from other stakers' deposits, and an emptied
  position restarts its period when staked again. The reward is flat per claim (not proportional
  to the stake) and a claim pays one period even after several.
- `examples/sep41/sep41.ts` — a token with the complete SEP-41 interface: the ten methods with the
  argument names of `soroban-sdk`'s `TokenInterface`, allowances under a struct key that expire by
  ledger number, `transfer` to `M...` addresses and the `approve`, `transfer`, `mint` and `burn`
  events. `scripts/sep41-check.mjs` calls it through the SDK's own `TokenClient`. `examples/token`
  stays as the short version.

## CLI

```bash
tsoroban check <file.ts>                       # validate, print diagnostics, "ok"
tsoroban build <file.ts> [--out dir]           # emit Rust, build the wasm, print wasm path/size/sha256
tsoroban build <file.ts> --out dir --deny-warnings   # fail on any warning, TSB101 included (also for deploy)
tsoroban build <file.ts> --print-rust          # also print the generated Rust
tsoroban deploy ... --allow-warnings           # mainnet denies TSB100 by default; this overrides
tsoroban test <file.ts> [--out dir]            # generate the host tests and run cargo test
tsoroban fmt <file.ts> [--check]               # print the emitted Rust formatted with rustfmt (--check exits 1 if it differs)
tsoroban deploy <file.ts> --network <net> --source <identity> [--alias name] [-- <ctor args>]
tsoroban invoke <id|alias> --network <net> --source <identity> [--send] -- <fn> [--arg value ...]
                                               # call a deployed contract (simulated read unless --send)
tsoroban init <name> [--out dir] [--template basic|token|sep41]
                                               # scaffold <name>/ with <name>.ts, README.md and .gitignore
tsoroban doctor [--json]                       # check node, cargo, wasm32v1-none, stellar and rustfmt
tsoroban explain <code>                        # explain a TSB### diagnostic and how to fix it
tsoroban mcp                                   # run the MCP server over stdio for AI agents
tsoroban lsp                                   # run the LSP server over stdio (editor diagnostics)
```

Exit codes: `0` success, `1` diagnostics or tool failure (message on stderr), `2` usage error.
`deploy` requires `--network` (`testnet`, `mainnet`, `futurenet`, `localnet`) and `--source`; the
constructor arguments go after `--`, exactly like `stellar contract deploy`. It prints `wasm:`,
`hash:`, `contract:` and, when the Stellar CLI links the submitted transaction, `tx: <hash>`.
`invoke` requires `--network` and `--source` and takes the function name plus its `--name value`
arguments after `--`; without `--send` it only simulates (a read), with `--send` it signs and
submits, printing the Stellar CLI output and `tx: <hash>` when the transaction is linked.

- `fmt` runs `rustfmt --edition 2021` on the generated Rust (it formats the output, not the
  TypeScript source) and needs `rustfmt` on PATH (`rustup component add rustfmt`).
- `init` validates the project name (kebab-case, at most 40 characters; the class name is its
  PascalCase form) and refuses to write into a non-empty directory. The `basic` template is a small
  counter contract; `token` is the token example; `sep41` is the complete SEP-41 token example
  (allowances with expiry, muxed transfers, burn).
- `doctor` exits 1 only when a required check fails (node >= 22.12.0, cargo, the `wasm32v1-none`
  target, the Stellar CLI); a missing `rustfmt` is reported as optional. `--json` prints
  `{ ok, checks: [{ name, ok, required, detail, hint? }] }`.
- `explain` accepts codes case-insensitively (`tsb003`), prints title, meaning and concrete hints,
  and exits 2 with the known codes for an unknown one.
- `lsp` (or the `tsoroban-lsp` bin) is a minimal Language Server Protocol server over stdio for
  editors: `initialize` (full-text document sync), `textDocument/didOpen` / `didChange` / `didClose`
  and `textDocument/publishDiagnostics` carrying the same `TSB###` diagnostics as `check` (errors
  and the `TSB100`-`TSB103` warnings).
