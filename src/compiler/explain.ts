export interface DiagnosticHelp {
  code: string;
  title: string;
  meaning: string;
  hints: string[];
}

const CATALOG: DiagnosticHelp[] = [
  {
    code: "TSB001",
    title: "Unsupported syntax or construct",
    meaning:
      "The source uses something outside the accepted TypeScript subset: a second class, arrow functions, try/catch, do/while, labelled loops, template literals, string concatenation, i++ updates, switch fallthrough breaks, and similar.",
    hints: [
      "Rewrite with if/else, while, for (let i: u32 = 0; i < n; i = i + 1) with an assignment update, or switch on an enum/@union value.",
      "Call the tsoroban_language MCP tool, or read docs/language.md, for the full list of accepted statements and expressions.",
    ],
  },
  {
    code: "TSB002",
    title: "Unknown name or recursive type",
    meaning:
      "A type, field, enum variant, event, function, state field or local does not exist, a type name is reserved, or a struct/@union refers to itself (directly or through other structs) which has no finite Rust size.",
    hints: [
      "Check spelling and declaration order: types, events, clients and unions are declared at the top level of the file, before use.",
      "State fields are read as this.field; locals and parameters keep their plain names. Map.get(...) / Vec.get(...) values need ?? default before reading fields.",
      "Break a recursive type cycle by storing an id or Address instead of the nested value.",
    ],
  },
  {
    code: "TSB003",
    title: "Type mismatch, numeric rule or missing return path",
    meaning:
      "An expression has the wrong type, a numeric literal breaks the integer rules (floats are rejected, u32 takes plain integers, u64/i64/i128 take bigint literals like 42n), a comparison mixes types, a struct literal field has the wrong type, or a non-void method can fall through without returning.",
    hints: [
      "Match the literal suffix to the annotated type: u32 = 42, i128 = 42n, bool = true.",
      "End every path of a non-void method with return or throw; if/else branches and an exhaustive switch all need to return.",
      "Pass the exact enum type of a switch case (no cross-enum comparisons); compare only integers of the same type.",
    ],
  },
  {
    code: "TSB004",
    title: "Missing type annotation",
    meaning: "Every parameter, method return type, state field and local variable needs an explicit type.",
    hints: [
      "Write it as name: Type on parameters and state fields, (): Type on methods and const/for-initializers.",
      "Use void for methods that return nothing; Result<void> for a tryCall of a void client method.",
    ],
  },
  {
    code: "TSB005",
    title: "Identifier longer than 30 characters",
    meaning: "Soroban symbols are limited to 30 characters; one of your names exceeds the limit.",
    hints: ["Shorten the type, field, variant, method, parameter or local name to 30 characters or fewer."],
  },
  {
    code: "TSB006",
    title: "throw problem",
    meaning:
      "throw must name a variant of the @error enum, and the file must declare exactly one @error enum (named Error) with explicit values.",
    hints: [
      "Declare @error export enum Error { Failed = 1 } and throw Error.Failed.",
      "A constructor cannot throw (TSB013); move validation to a method.",
    ],
  },
  {
    code: "TSB007",
    title: "Map or Vec misuse",
    meaning:
      "Map is only allowed as a @persistent state field whose key is a scalar type or a struct of scalar fields and whose value is a value type; Vec<T> takes one value type that is not void, Vec, Map or a client; collections are rejected in payloads, struct fields, parameters that are Map, and other places the subset forbids. A struct key must fit the network limit of 250 bytes per ledger key.",
    hints: [
      "For a key made of two values, declare a struct: interface AllowanceKey { owner: Address; spender: Address } and Map<AllowanceKey, i128>.",
      "Use Map<Address, i128> or Map<u32, Profile> as a @persistent field and write it with .set(key, value) and .get(key) ?? default.",
      "Use Vec<u32>, Vec<string>, Vec<MyStruct> or Vec<MyUnion>; do not nest Vec inside Vec or Map inside Vec.",
      "Use @persistent (not @instance/@temporary) for Map state fields.",
    ],
  },
  {
    code: "TSB008",
    title: "requireAuth() on a non-Address",
    meaning: "Only Address values have requireAuth(); the receiver of requireAuth() has another type.",
    hints: ["Call who.requireAuth() on an Address parameter or state field, before writing state."],
  },
  {
    code: "TSB009",
    title: "Unsupported statement, expression or method call",
    meaning:
      "An expression form is not supported (field access on a non-struct, calling an unknown method or builtin), a Map state field is assigned directly, or an object literal has no known struct type.",
    hints: [
      "Use this.map.set(key, value) instead of assigning to a Map field.",
      "Annotate the destination so the struct type is known: const p: Profile = { owner: owner, score: 0, active: false };",
      "Supported collection methods are Map get/set/has and Vec len/isEmpty/get/push/set; other names are rejected.",
    ],
  },
  {
    code: "TSB010",
    title: "Missing or duplicate @contract class",
    meaning: "A contract file declares exactly one @contract class.",
    hints: ["Keep one @contract export class and move helper types to top-level interface/@union declarations."],
  },
  {
    code: "TSB011",
    title: "Optional value used without ??",
    meaning:
      "Map.get(key), Vec.get(index) and MuxedAddress.id() return an optional value that must be unwrapped with ?? default before use; ?? may only be applied to those optionals.",
    hints: [
      "Write const current: i128 = this.balances.get(owner) ?? 0n; and const n: Note = notes.get(i) ?? fallback;.",
      "Do not use ?? on non-optional values (for example a Map field read without .get).",
    ],
  },
  {
    code: "TSB012",
    title: "emit mismatch",
    meaning:
      "emit(Event, payload) must name a declared @event interface and provide exactly its fields, no duplicates, with matching types.",
    hints: [
      "Declare @event export interface Transfer { from: Address; to: Address; amount: i128 } and emit(Transfer, { from: from, to: to, amount: amount }).",
      "A Symbol field accepts a string literal; string literals are accepted for string fields.",
    ],
  },
  {
    code: "TSB013",
    title: "throw or requireAuth() inside a @constructor",
    meaning: "A @constructor runs before the contract is usable and may only assign state from its parameters.",
    hints: ["Keep init(owner: Address): void { this.owner = owner; } minimal and validate inputs in a normal method."],
  },
  {
    code: "TSB014",
    title: "State read inside a @constructor",
    meaning: "The constructor cannot read state (including state collections such as Map and Vec) because no entry exists yet.",
    hints: ["Pass initial values as constructor parameters and assign them; read state in methods after deployment."],
  },
  {
    code: "TSB015",
    title: "Duplicate name",
    meaning:
      "Two declarations share a name in the same scope: types, fields, methods, parameters, locals, enum variants, payload fields, switch bindings (or a switch case repeated), or a binding that reuses an existing local.",
    hints: [
      "Rename one of the two declarations; switch bindings must not shadow existing locals.",
      "Write _ for a switch binding that is intentionally ignored.",
    ],
  },
  {
    code: "TSB016",
    title: "Invalid @error value",
    meaning: "Variants of the @error enum need explicit, distinct integer values starting at 1.",
    hints: ["Write @error export enum Error { InvalidAmount = 1, InsufficientBalance = 2 }."],
  },
  {
    code: "TSB017",
    title: "Struct literal problem",
    meaning: "A struct literal is missing a field, names a field that does not exist, or repeats a field.",
    hints: ["Provide every field of the interface once, using the declared names and types."],
  },
  {
    code: "TSB018",
    title: "User enum or @union problem",
    meaning:
      "A plain enum or @union has no variants, or a plain enum variant carries a value. Plain enums are unit variants only; @union variants are written Name: void or Name(field: Type): void.",
    hints: [
      "Add at least one variant.",
      "For payload variants use @union interface Command { Pause: void; Rename(name: string): void } and switch over it.",
    ],
  },
  {
    code: "TSB019",
    title: "Cross-contract client problem",
    meaning:
      "A @client interface may only appear as the type of a local handle initialized with clientAt(Client, address); handles cannot be reassigned, stored, passed or returned, and client methods take and return value types only.",
    hints: [
      "Declare @client export interface Token { transfer(from: Address, to: Address, amount: i128): void; balance(owner: Address): i128 } and use const token: Token = clientAt(Token, this.token);.",
      "Keep the interface non-empty and avoid Map, Vec-of-client or client types in fields/parameters.",
    ],
  },
  {
    code: "TSB020",
    title: "Loop control problem",
    meaning:
      "break/continue were used outside a for or while loop, or break was written directly inside a switch case (cases never fall through in tsoroban).",
    hints: [
      "Break and continue apply to the innermost for/while loop; a switch case ends on its own, so remove the break.",
      "Inside a switch case that is itself inside a loop, a break in a nested loop applies to that loop.",
    ],
  },
  {
    code: "TSB021",
    title: "tryCall misuse",
    meaning: "tryCall takes exactly one client method call on a handle created with clientAt, for example tryCall(token.transfer(from, to, amount)).",
    hints: [
      "Pass a single handle.method(args...) call; do not pass literals or calls on other values.",
      "The result is a Result<T> local; switch over it with Result.Ok and Result.Err(err).",
    ],
  },
  {
    code: "TSB022",
    title: "switch problem",
    meaning:
      "The switch selector must be a user enum, @union, Result or InvokeError value; cases must be exhaustive or have one last default clause; labels are Enum.Variant or Enum.Variant(a, b), bindings must match the payload count, and a variant cannot repeat.",
    hints: [
      "Cover every variant or add default: as the last clause.",
      "For Result use case Result.Ok (or Result.Ok(value)) and case Result.Err(err); for InvokeError use case InvokeError.Contract(code) and case InvokeError.Abort.",
      "Match the binding count to the payload: a unit variant takes none, Add(owner, amount) takes two.",
    ],
  },
  {
    code: "TSB023",
    title: "Result problem",
    meaning:
      "Result<T> and InvokeError only exist as locals produced by tryCall (Result<T> with T a value type or void) and cannot be stored in state, returned, passed as parameters, or placed in structs, events, Map, Vec or union payloads.",
    hints: [
      "Write const res: Result<void> = tryCall(token.transfer(from, to, amount)); and consume it with switch before the end of the method.",
      "Unwrap the value inside case Result.Ok(value): and re-wrap what you keep in your own state or @union type.",
      "Result takes one type argument: Result<i128> or Result<void>; nested Result, Map inside Result and a bool annotation are rejected.",
    ],
  },
  {
    code: "TSB024",
    title: "unwrapCall problem",
    meaning:
      "unwrapCall(result, Error.Variant) unwraps a Result<T> local from tryCall: it returns T (or nothing for Result<void>) on Ok and throws the named error variant on Err. It needs an @error enum, a Result<T> value and a valid Error.Variant as its second argument, and it cannot run in a @constructor.",
    hints: [
      "Write const amount: i128 = unwrapCall(res, Error.TransferFailed); after const res: Result<i128> = tryCall(token.balance(owner));.",
      "Use switch over Result and InvokeError when each failure code needs different handling; unwrapCall is the short form when every failure maps to one error.",
      "unwrapCall throws, so the method returns Result and a @constructor cannot use it (TSB013).",
    ],
  },
  {
    code: "TSB025",
    title: "TypeScript syntax error",
    meaning:
      "The file is not syntactically valid TypeScript (a missing parenthesis, brace or a truncated file). The TypeScript parser recovers from these errors, so tsoroban checks them explicitly instead of compiling a guess.",
    hints: [
      "Fix the reported TypeScript error first (TS1005, TS1128, ...) and run check again.",
      "A truncated file, for example from an interrupted generator, shows up here.",
    ],
  },
  {
    code: "TSB026",
    title: "Reserved or conflicting name",
    meaning:
      "A type, field, parameter, local, binding or method is not a valid Rust identifier, is a Rust keyword, shadows a compiler-generated name (env, DataKey, ContractError, Env) or collides with a generated client struct such as '@client Foo' -> FooClient.",
    hints: [
      "Rename the identifier using only letters, digits and _ (no $), and avoid Rust keywords such as type, match, fn, let, mut, ref, self.",
      "Do not name parameters, locals or bindings 'env': every method already has an env: Env parameter.",
      "A @client interface Foo generates FooClient; pick another name for a type called FooClient.",
    ],
  },
  {
    code: "TSB027",
    title: "Invalid Symbol literal",
    meaning:
      "A string literal used where a Symbol is expected must be a valid Soroban Symbol: 1 to 32 characters from a-z, A-Z, 0-9 and _.",
    hints: [
      "Shorten the literal to at most 32 characters and remove spaces and punctuation.",
      "String state or return values with spaces belong in 'string', not Symbol.",
    ],
  },
  {
    code: "TSB028",
    title: "@view method is not read-only",
    meaning:
      "@view promises that the method only reads local state. A @view method that writes state (assignment, Map.set, Vec push/set), calls tokenTransfer, or calls a @client method not marked read-only is rejected. TypeScript forbids decorators on interface members, so a read-only client method is marked with \"// @view\" or \"// @view: ...\" (or a single-line \"/** @view */\") alone on the line immediately before the method; any other comment mentioning @view gets TSB102 and does not mark the method. Marked client calls are allowed even with contractAddress() as an argument. The promise is local: a marked callee is trusted by that marker.",
    hints: [
      "Remove @view if the method changes state or moves tokens.",
      "Read-only methods that call a @client method can keep @view; document that the callee may still change its own state.",
    ],
  },
  {
    code: "TSB102",
    title: "Warning: a marker comment that is not valid",
    meaning:
      "A marker comment was ignored. A @client interface method with a leading comment that mentions @view but is not a valid marker is treated as a normal (non-view) client call: if the method is a read, put // @view or // @view: ... (or a single-line /** @view */) alone on the line immediately before it. A contract method with // @allow TSB101|TSB103 that is misplaced (not alone on the line immediately above the method — between the decorator and the method, above the class, or sharing a line), missing its reason, names another code (TSB100 cannot be allowed), or is no longer needed (the method has no such warning) is also reported here and ignored.",
    hints: [
      "Put // @view (optionally followed by a description) on its own line directly above the client method.",
      "Write // @allow TSB101: reason or // @allow TSB103: reason alone on the line immediately above the method; the reason is required.",
      "If the method no longer has that warning, delete the @allow comment.",
    ],
  },
  {
    code: "TSB100",
    title: "Warning: missing or path-dependent requireAuth()",
    meaning:
      "Path-sensitive check: a non-constructor method can reach an effect (state write, Map.set/Vec push, tokenTransfer, client call or tryCall) without requireAuth() having run on that path, including when an early return skips it. When no requireAuth() exists anywhere the message names the effect; when it exists but a path misses it, the message says whether the effect runs before requireAuth() or only a branch/early return skipped it. Moving the contract's own funds includes tokenTransfer from contractAddress() or an unknown-origin address (state/struct field, Vec element, call result) and non-view @client calls receiving contractAddress(). Unknown origins are treated conservatively: a local reloaded from a state field counts as a candidate even if that field can never hold the contract address (no annotation to opt out yet). State analysis keeps at most two states per point, so methods with many branches stay fast.",
    hints: [
      "Call who.requireAuth() (the Address that must approve the change) before the effect, on every path, before any early return.",
      "For tokenTransfer, authenticate the owner of the source address; when the source is contractAddress(), authenticate whoever is allowed to move the contract's own funds.",
      "Mark a truly read-only method @view and an intentionally open one @public (@public still warns when the method moves the contract's own funds).",
      "Use --deny-warnings on build/deploy to fail on warnings; mainnet deploys and the MCP tools deny TSB100 by default (deploy accepts --allow-warnings to override).",
    ],
  },
  {
    code: "TSB101",
    title: "Warning: authorizing a caller-chosen parameter",
    meaning:
      "Heuristic: the method calls requireAuth() only on an Address parameter (chosen by whoever calls), writes a non-Map, non-Vec state field without keying a Map write by that address, and has no real guard comparing the parameter with state (directly or through a local alias) that rejects on mismatch or wraps the write. A caller can pass their own address and authorize themselves. It is advisory: it does not block mainnet or the MCP gate. When the same pattern moves the contract's own funds it is reported as TSB103 instead, which does block the gate.",
    hints: [
      "Compare the address with state (for example this.owner == who) before authorizing, or store per-address data keyed by it with Map.set(who, ...).",
      "If the method is intentionally open, mark it @public, or put // @allow TSB101: reason on the line immediately above the method.",
    ],
  },
  {
    code: "TSB103",
    title: "Warning: own funds sent without a stored voucher",
    meaning:
      "Path-sensitive security gate: the contract's own funds leave (tokenTransfer whose source is contractAddress(), a local that held it, or an unknown origin; or a non-view @client call whose payer may be ours) after requireAuth(), on a path where no address stored in the contract vouched for the payout. A path is vouched when a stored address signed and the method did not overwrite that field first (this.owner.requireAuth()), when the signer was compared with a state address and rejected on mismatch, when the signer has a stored balance (a numeric Map entry or an i128/u128 field of a struct stored in a Map) that is checked and debited for the same address on the same path before the payout, or when the signer is in a state Map whitelist checked on the path. The analysis merges paths by intersecting the facts they proved, so a guard that only covers one branch does not count. For @client calls the payer is argument 0 of transfer/burn/approve, argument 1 of transfer_from/burn_from, or any call with contractAddress() in its first argument. It is not silenced by @public, blocks mainnet deploys and the MCP tools (deploy --allow-warnings overrides), and one method can opt out with // @allow TSB103: reason on the line immediately above it.",
    hints: [
      "Authorize a stored address instead of the caller's: this.owner.requireAuth(), or compare the signer with state and throw on mismatch before any payout.",
      "For withdrawals, check and debit a balance stored for the signer (this.bal.get(who) ?? 0n compared with the amount, then this.bal.set(who, ...)) or check a state Map whitelist (Map.has / Map.get(...) ?? false).",
      "If the payout is intentional and the heuristic cannot see the entitlement, put // @allow TSB103: reason alone on the line immediately above the method instead of disabling the gate with --allow-warnings.",
    ],
  },
];

const BY_CODE = new Map(CATALOG.map((entry) => [entry.code, entry]));

export function listDiagnosticCodes(): string[] {
  return CATALOG.map((entry) => entry.code);
}

export function explainDiagnostic(code: string): DiagnosticHelp | undefined {
  return BY_CODE.get(code.trim().toUpperCase());
}
