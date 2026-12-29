import type { Diagnostic, Severity } from "../diagnostics.js";
import type {
  ClientDecl,
  ContractDecl,
  EventDecl,
  Expr,
  MethodDecl,
  Param,
  Position,
  StateField,
  Stmt,
  StructDecl,
  SubsetAST,
  SwitchCase,
  UserEnumDecl,
  VarDecl,
} from "./ast.js";
import { pascalCase } from "./ir.js";
import { walkExpr, walkStatements } from "./walk.js";
import {
  describe,
  isInteger,
  isMap,
  isScalar,
  isVec,
  sameType,
  MUXED_ADDRESS,
  type TypeRef,
} from "./types.js";

const OPTION = "Option";
/** Types an optional event field can have: data fields, never topics. */
const OPTIONAL_EVENT_TYPES = new Set(["u32", "u64", "i64", "i128", "bool", "string"]);
const NOT_VEC = Symbol("not-a-vec-call");
const MAX_NAME = 30;
const U32_MAX = 4294967295n;
const U64_MAX = 18446744073709551615n;
const I64_MAX = 9223372036854775807n;
const I64_ABS_MIN = 9223372036854775808n;
const I128_MAX = (1n << 127n) - 1n;
const I128_ABS_MIN = 1n << 127n;
const RESERVED_TYPES = new Set([
  "Map",
  "Option",
  "Error",
  "Result",
  "InvokeError",
  "DataKey",
  "ContractError",
  "Env",
  "String",
  "Symbol",
  "Address",
  "MuxedAddress",
  "Vec",
  "TokenClient",
  "IntoVal",
  "Val",
]);
const RUST_KEYWORDS = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
  "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
  "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
  "use", "where", "while", "abstract", "become", "box", "do", "final", "macro", "override",
  "priv", "typeof", "unsized", "virtual", "yield", "try", "gen",
]);
const RESERVED_IDENTIFIERS = new Set([
  "env",
  "DataKey",
  "ContractError",
  "Env",
  "None",
  "Some",
  "Ok",
  "Err",
]);
const RUST_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SYMBOL_LITERAL = /^[A-Za-z0-9_]{1,32}$/;

function optionOf(inner: TypeRef): TypeRef {
  return { name: OPTION, args: [inner] };
}



/** Largest ledger key the network accepts (contract_data_key_size_bytes). */
const MAX_LEDGER_KEY_BYTES = 250;

/** XDR size of a string or symbol: a length and the bytes, padded to four. */
function xdrText(length: number): number {
  return 4 + Math.ceil(length / 4) * 4;
}

/**
 * XDR size of the ledger key `DataKey::Field(Struct { ... })`, counting account addresses and
 * empty strings and symbols: what it takes before any text the caller chooses.
 */
function structKeyBytes(rustVariant: string, fields: { name: string; type: TypeRef }[]): number {
  const valueBytes: Record<string, number> = { u32: 8, bool: 8, u64: 12, i64: 12, i128: 20, Address: 44 };
  const variant = 4 + xdrText(rustVariant.length);
  const entries = fields.map((field) => 4 + xdrText(field.name.length) + (valueBytes[field.type.name] ?? 8));
  // Entry kind, contract address and durability; the enum as a vec; the struct as a map.
  return 4 + 36 + 4 + 12 + variant + 12 + entries.reduce((sum, size) => sum + size, 0);
}

function isOption(type: TypeRef): boolean {
  return type.name === OPTION;
}

function containsRequireAuth(expr: Expr): boolean {
  let found = false;
  walkExpr(expr, {
    onExpr: (node) => {
      if (
        node.kind === "call" &&
        node.callee.kind === "prop" &&
        node.callee.name === "requireAuth"
      ) {
        found = true;
      }
    },
  });
  return found;
}

interface Local {
  type: TypeRef;
  isConst: boolean;
  isParam?: boolean;
  /** Unique Rust identifier for this declaration (scope-safe, never collides). */
  rustName: string;
}

interface FnState {
  method: MethodDecl;
  inConstructor: boolean;
  locals: Map<string, Local>;
  hasThrow: boolean;
  hasRequireAuth: boolean;
  /** True when a requireAuth() call runs outside every branch/loop of the method. */
  hasTopLevelRequireAuth: boolean;
  writesState: boolean;
  /** tokenTransfer or a client call: the method can move funds or call other contracts. */
  hasExternal: boolean;
  /** tokenTransfer whose source is contractAddress() (directly or through a local). */
  movesOwnFunds: boolean;
  /** Locals that currently hold contractAddress() (or a copy of it). */
  contractAddressLocals: Set<string>;
  /** Rust local names already allocated in this method (for disambiguation). */
  usedRustNames: Set<string>;
  hasAddressParam: boolean;
  /** Nesting depth inside if/while/for/forOf/switch bodies (not conditions). */
  branchDepth: number;
  loopDepth: number;
  switchCaseDepth: number;
}

interface FlowContext {
  /** True when `this.<field>.<method>(...)` writes contract state. */
  isStateWrite: (field: string, method: string) => boolean;
  /** Rust local name of a client handle -> @client interface name. */
  clientHandles: Map<string, string>;
  /** True when the @client interface marks the method @view (read-only). */
  clientMethodIsView: (clientName: string, method: string) => boolean;
  /** True when the argument expression may carry an Address (Address, struct, Vec, enum or unknown). */
  isAddressTyped: (expr: Expr) => boolean;
  /** True when values of this type may carry an Address inside (Address, Vec, struct, enum). */
  typeMayCarryAddress: (type: TypeRef) => boolean;
  /** True when `this.<field>` is a Map state field. */
  isMapField: (field: string) => boolean;
  /** True when `this.<field>` is a Map whose values are numbers (balances, not a whitelist). */
  isNumericMapField: (field: string) => boolean;
  /** Amount fields (i128/u128) of the struct stored in `this.<field>`: `Map<Address, Stake>` balances. */
  amountFieldsOf: (field: string) => string[];
}

type ViolationReason = "before-auth" | "conditional";

interface FlowState {
  authorized: boolean;
  /** Rust local names definitely holding contractAddress() on this path. */
  contractLocals: Set<string>;
  /** Rust local names with unknown Address provenance (state/struct/Vec/call-derived). */
  maybeLocals: Set<string>;
  /**
   * Facts proven on every path that reaches this state (merged by intersection):
   * `trusted` (a stored/entitled address signed), `auth:x` (x signed), `ok:x` (x equals a stored
   * address or has a stored entitlement), `state:x` (local x was read from state), `alias:x=y`,
   * `ent:x=y` (local x is this.map.get(y) ?? 0/false).
   */
  facts: Set<string>;
  /** State fields overwritten in this method with a value that does not come from state. */
  dirty: Set<string>;
}

interface FlowFlags {
  /** Own funds leave on an authorized path where no stored address vouched for the call. */
  payoutViolation: boolean;
  payoutParam?: string;
  /** State fields written with caller data on a path where no stored address vouched for the call. */
  openWrites: Set<string>;
  effectViolation: boolean;
  ownFundsViolation: boolean;
  ownTransfer: boolean;
  /** Some path returns, throws or falls through without requireAuth() having run. */
  unauthorizedExit: boolean;
  reasons: Set<ViolationReason>;
}

interface FlowResult extends FlowFlags {
  /** Paths that continue after this block normally. */
  fall: FlowState[];
  /** Paths that exit the enclosing loop with break. */
  breaks: FlowState[];
  /** Paths that continue the enclosing loop with continue. */
  continues: FlowState[];
}

const LOCAL_SAFE_METHODS = new Set(["requireAuth", "len", "isEmpty", "get", "push", "set"]);

function emptyFlags(): FlowFlags {
  return {
    openWrites: new Set<string>(),
    payoutViolation: false,
    effectViolation: false,
    ownFundsViolation: false,
    ownTransfer: false,
    unauthorizedExit: false,
    reasons: new Set<ViolationReason>(),
  };
}

function addFlags(target: FlowFlags, ...sources: FlowFlags[]): void {
  for (const source of sources) {
    for (const field of source.openWrites) target.openWrites.add(field);
    target.payoutViolation = target.payoutViolation || source.payoutViolation;
    if (target.payoutParam === undefined && source.payoutParam !== undefined) target.payoutParam = source.payoutParam;
    target.effectViolation = target.effectViolation || source.effectViolation;
    target.ownFundsViolation = target.ownFundsViolation || source.ownFundsViolation;
    target.ownTransfer = target.ownTransfer || source.ownTransfer;
    target.unauthorizedExit = target.unauthorizedExit || source.unauthorizedExit;
    for (const reason of source.reasons) target.reasons.add(reason);
  }
}

function cloneState(state: FlowState): FlowState {
  return {
    authorized: state.authorized,
    contractLocals: new Set(state.contractLocals),
    maybeLocals: new Set(state.maybeLocals),
    facts: new Set(state.facts),
    dirty: new Set(state.dirty),
  };
}

function stateKey(state: FlowState): string {
  return `${state.authorized ? "1" : "0"}|c:${[...state.contractLocals].sort().join(",")}|m:${[...state.maybeLocals].sort().join(",")}|f:${[...state.facts].sort().join(",")}|d:${[...state.dirty].sort().join(",")}`;
}

/**
 * Intersection, except for boolean flags: `when:ok=x` (ok being true proves x) also survives a path
 * where ok is known to be false (`isfalse:ok`), because there it proves nothing wrong.
 */
function mergeFacts(a: Set<string>, b: Set<string>): Set<string> {
  const merged = new Set<string>();
  const keep = (from: Set<string>, other: Set<string>): void => {
    for (const fact of from) {
      if (other.has(fact)) merged.add(fact);
      else if (fact.startsWith("when:") && other.has(`isfalse:${fact.slice(5, fact.indexOf("="))}`)) merged.add(fact);
    }
  };
  keep(a, b);
  keep(b, a);
  return merged;
}

function mergeStates(...groups: FlowState[][]): FlowState[] {
  // At most two states: authorized and unauthorized, each with the union of contractAddress
  // locals reachable under that authorization. This keeps the analysis linear in method size
  // (a per-taint-set product would be exponential in the number of ifs that taint a new local).
  const byAuth = new Map<boolean, FlowState>();
  for (const group of groups) {
    for (const state of group) {
      const existing = byAuth.get(state.authorized);
      if (!existing) {
        byAuth.set(state.authorized, cloneState(state));
      } else {
        for (const name of state.contractLocals) existing.contractLocals.add(name);
        for (const name of state.maybeLocals) existing.maybeLocals.add(name);
        for (const name of state.dirty) existing.dirty.add(name);
        existing.facts = mergeFacts(existing.facts, state.facts);
      }
    }
  }
  return [...byAuth.values()].sort((a, b) => Number(a.authorized) - Number(b.authorized));
}

/** True when the expression performs a state write, moves funds or calls another contract. */
function containsEffect(expr: Expr, ctx: FlowContext): boolean {
  let found = false;
  walkExpr(expr, {
    onExpr: (node) => {
      if (found || node.kind !== "call" || node.muxedPart !== undefined) return;
      const callee = node.callee;
      if (callee.kind === "ident") {
        if (callee.name === "tokenTransfer" || callee.name === "tryCall" || callee.name === "unwrapCall") {
          found = true;
        }
        return;
      }
      if (callee.kind !== "prop") return;
      if (callee.object.kind === "prop" && callee.object.object.kind === "this") {
        if (ctx.isStateWrite(callee.object.name, callee.name)) found = true;
        return;
      }
      if (callee.object.kind === "ident") {
        const handle = callee.object.rustName ?? callee.object.name;
        if (ctx.clientHandles.has(handle)) {
          found = true;
        } else if (!LOCAL_SAFE_METHODS.has(callee.name)) {
          found = true;
        }
      }
    },
  });
  return found;
}

/** `to.address()` on a MuxedAddress parameter stands for `to` itself. */
function muxedSource(expr: Expr): Expr | undefined {
  if (expr.kind !== "call" || expr.muxedPart !== "address" || expr.callee.kind !== "prop") return undefined;
  return expr.callee.object;
}

function isContractAddressExpr(expr: Expr, state: FlowState): boolean {
  if (expr.kind === "call" && expr.callee.kind === "ident" && expr.callee.name === "contractAddress") {
    return true;
  }
  if (expr.kind === "ident") return state.contractLocals.has(expr.rustName ?? expr.name);
  return false;
}

/** Unknown Address provenance: state/struct fields, Vec elements, call results, maybe-locals. */
function isMaybeOwnExpr(expr: Expr, state: FlowState): boolean {
  if (isContractAddressExpr(expr, state)) return false;
  if (expr.kind === "ident") return state.maybeLocals.has(expr.rustName ?? expr.name);
  const muxed = muxedSource(expr);
  if (muxed) return isMaybeOwnExpr(muxed, state);
  if (expr.kind === "prop" || expr.kind === "call") return true;
  if (expr.kind === "nullish") {
    return isMaybeOwnExpr(expr.left, state) || isMaybeOwnExpr(expr.right, state);
  }
  if (expr.kind === "binary") {
    return isMaybeOwnExpr(expr.left, state) || isMaybeOwnExpr(expr.right, state);
  }
  return false;
}

/** Conservative: definitely the contract, or an origin we cannot prove is another address. */
function sourceMayBeOwn(expr: Expr, state: FlowState): boolean {
  return isContractAddressExpr(expr, state) || isMaybeOwnExpr(expr, state);
}

/** True when the expression contains contractAddress() or a maybe-local anywhere inside it. */
function containsOwnRef(expr: Expr, state: FlowState): boolean {
  let found = false;
  walkExpr(expr, {
    onExpr: (node) => {
      if (isContractAddressExpr(node, state)) found = true;
      if (node.kind === "ident" && state.maybeLocals.has(node.rustName ?? node.name)) found = true;
    },
  });
  return found;
}

/** A client argument that is, or carries inside a struct/Vec literal, an address that may be ours. */
function argMayCarryOwn(arg: Expr, state: FlowState, ctx: FlowContext): boolean {
  if (arg.kind !== "object" && arg.kind !== "array") {
    return ctx.isAddressTyped(arg) && sourceMayBeOwn(arg, state);
  }
  let found = false;
  walkExpr(arg, {
    onExpr: (node) => {
      if (isContractAddressExpr(node, state)) found = true;
      if (node.kind === "ident" && state.maybeLocals.has(node.rustName ?? node.name)) found = true;
    },
  });
  return found;
}

function containsOwnFundsTransfer(expr: Expr, state: FlowState, ctx: FlowContext): boolean {
  let found = false;
  walkExpr(expr, {
    onExpr: (node) => {
      if (found || node.kind !== "call") return;
      const callee = node.callee;
      if (callee.kind === "ident") {
        if (callee.name !== "tokenTransfer") return;
        const source = node.args[1];
        if (source && sourceMayBeOwn(source, state)) found = true;
        return;
      }
      if (callee.kind !== "prop" || callee.object.kind !== "ident") return;
      const handle = callee.object.rustName ?? callee.object.name;
      const clientName = ctx.clientHandles.get(handle);
      if (!clientName) return;
      if (ctx.clientMethodIsView(clientName, callee.name)) return;
      if (node.args.some((arg) => argMayCarryOwn(arg, state, ctx))) found = true;
    },
  });
  return found;
}

function containsTokenTransfer(expr: Expr): boolean {
  let found = false;
  walkExpr(expr, {
    onExpr: (node) => {
      if (node.kind === "call" && node.callee.kind === "ident" && node.callee.name === "tokenTransfer") {
        found = true;
      }
    },
  });
  return found;
}

function bodyCallsTokenTransfer(stmts: Stmt[]): boolean {
  let found = false;
  walkStatements(stmts, {
    onExpr: (expr) => {
      if (expr.kind === "call" && expr.callee.kind === "ident" && expr.callee.name === "tokenTransfer") {
        found = true;
      }
    },
  });
  return found;
}

function isContractAddressCall(expr: Expr): boolean {
  return expr.kind === "call" && expr.callee.kind === "ident" && expr.callee.name === "contractAddress";
}

/** `if (x == contractAddress())` / `if (x != contractAddress())` guards refine x on each branch. */
function contractAddressGuard(expr: Expr): { local: string; equal: boolean } | undefined {
  if (expr.kind !== "binary") return undefined;
  const equal = expr.op === "==" || expr.op === "===";
  const notEqual = expr.op === "!=" || expr.op === "!==";
  if (!equal && !notEqual) return undefined;
  if (expr.left.kind === "ident" && isContractAddressCall(expr.right)) {
    return { local: expr.left.rustName ?? expr.left.name, equal };
  }
  if (expr.right.kind === "ident" && isContractAddressCall(expr.left)) {
    return { local: expr.right.rustName ?? expr.right.name, equal };
  }
  return undefined;
}

// ---------- trust facts: who vouched for a payout ----------

/** Stable name of an address expression: a local/parameter, or a field path of one (`p.to`). */
function factName(expr: Expr, state: FlowState): string | undefined {
  const muxed = muxedSource(expr);
  if (muxed) return factName(muxed, state);
  let raw: string | undefined;
  if (expr.kind === "ident") raw = expr.rustName ?? expr.name;
  else if (expr.kind === "prop" && !expr.enumOf && expr.object.kind !== "this") {
    const base = factName(expr.object, state);
    if (base !== undefined) raw = `${base}.${expr.name}`;
  }
  if (raw === undefined) return undefined;
  for (const fact of state.facts) if (fact.startsWith(`alias:${raw}=`)) return fact.slice(raw.length + 7);
  return raw;
}

/** The value was read from this contract's storage (and that field was not overwritten here). */
function comesFromState(expr: Expr, state: FlowState): boolean {
  if (expr.kind === "ident") return state.facts.has(`state:${expr.rustName ?? expr.name}`);
  if (expr.kind === "nullish") return comesFromState(expr.left, state) && comesFromState(expr.right, state);
  if (expr.kind === "object") {
    return expr.props.every(
      ({ value }) => value.kind === "number" || value.kind === "bool" || value.kind === "string" || comesFromState(value, state),
    );
  }
  if (expr.kind === "prop" && !expr.enumOf) {
    if (expr.object.kind === "this") return !state.dirty.has(expr.name);
    return comesFromState(expr.object, state);
  }
  if (expr.kind === "call" && expr.callee.kind === "prop" && expr.callee.name === "get") {
    return comesFromState(expr.callee.object, state);
  }
  return false;
}

/** A stored entitlement: the address it belongs to, the Map it lives in and whether it is a balance. */
interface Entitlement {
  owner: string;
  map: string;
  /** True for `this.map.get(who) ?? 0n` (a balance that must be debited); false for `?? false` whitelists. */
  balance: boolean;
}

function factValue(state: FlowState, prefix: string): string | undefined {
  for (const fact of state.facts) if (fact.startsWith(prefix)) return fact.slice(prefix.length);
  return undefined;
}

/**
 * `this.map.get(who) ?? 0n` / `?? false`, or a local holding it. A balance entitlement only vouches
 * for a payout when the same Map is debited for the same address on that path (see settleTrust).
 */
function entitlementOf(expr: Expr, state: FlowState, ctx: FlowContext): Entitlement | undefined {
  if (expr.kind === "ident") {
    const name = expr.rustName ?? expr.name;
    const owner = factValue(state, `ent:${name}=`);
    if (owner === undefined) return undefined;
    const balanceMap = factValue(state, `entmap:${name}=`);
    if (balanceMap !== undefined) return { owner, map: balanceMap, balance: true };
    const whitelistMap = factValue(state, `entwl:${name}=`);
    if (whitelistMap !== undefined) return { owner, map: whitelistMap, balance: false };
    return undefined;
  }
  if (expr.kind === "prop" && !expr.enumOf && expr.object.kind === "ident") {
    // `s.amount`, with `s = this.stakes.get(who) ?? { amount: 0n, ... }`.
    const name = `${expr.object.rustName ?? expr.object.name}.${expr.name}`;
    const owner = factValue(state, `ent:${name}=`);
    const map = factValue(state, `entmap:${name}=`);
    return owner === undefined || map === undefined ? undefined : { owner, map, balance: true };
  }
  if (expr.kind !== "nullish" || expr.left.kind !== "call" || expr.left.callee.kind !== "prop") return undefined;
  const callee = expr.left.callee;
  if (callee.name !== "get" || callee.object.kind !== "prop" || callee.object.object.kind !== "this") return undefined;
  if (!ctx.isMapField(callee.object.name) || state.dirty.has(callee.object.name)) return undefined;
  const falsy = (expr.right.kind === "bool" && !expr.right.value) || (expr.right.kind === "number" && Number(expr.right.raw) === 0);
  if (!falsy) return undefined;
  const key = expr.left.args[0];
  const owner = key ? factName(key, state) : undefined;
  if (owner === undefined) return undefined;
  return { owner, map: callee.object.name, balance: expr.right.kind === "number" };
}

/** `this.stakes.get(who) ?? { amount: 0n, ... }`: one balance per amount field, stored as `stakes.amount`. */
function structBalances(value: Expr, state: FlowState, ctx: FlowContext): { field: string; owner: string; map: string }[] {
  if (value.kind !== "nullish" || value.right.kind !== "object" || value.left.kind !== "call") return [];
  const callee = value.left.callee;
  if (callee.kind !== "prop" || callee.name !== "get" || callee.object.kind !== "prop" || callee.object.object.kind !== "this") return [];
  const map = callee.object.name;
  const key = value.left.args[0];
  const owner = key ? factName(key, state) : undefined;
  if (owner === undefined || !ctx.isMapField(map) || state.dirty.has(map)) return [];
  const amounts = ctx.amountFieldsOf(map);
  return value.right.props
    .filter((item) => amounts.includes(item.name) && item.value.kind === "number" && Number(item.value.raw) === 0)
    .map((item) => ({ field: item.name, owner, map: `${map}.${item.name}` }));
}

/** The stored balance itself, or that balance plus something, directly or through a local. */
function isCredit(expr: Expr, map: string, owner: string | undefined, state: FlowState, ctx: FlowContext): boolean {
  if (expr.kind === "ident" && state.facts.has(`credit:${expr.rustName ?? expr.name}=${map}=${owner}`)) return true;
  const entitlement = entitlementOf(expr, state, ctx);
  if (entitlement !== undefined && entitlement.map === map && entitlement.owner === owner) return true;
  return expr.kind === "binary" && expr.op === "+" && (isCredit(expr.left, map, owner, state, ctx) || isCredit(expr.right, map, owner, state, ctx));
}

/** `balance - amount`, or a local holding it: what is left of a stored balance. */
function remainderOf(expr: Expr, state: FlowState, ctx: FlowContext): Entitlement | undefined {
  if (expr.kind === "ident") {
    const name = expr.rustName ?? expr.name;
    const owner = factValue(state, `rem:${name}=`);
    const map = factValue(state, `remmap:${name}=`);
    return owner === undefined || map === undefined ? undefined : { owner, map, balance: true };
  }
  if (expr.kind !== "binary" || expr.op !== "-") return undefined;
  const entitlement = entitlementOf(expr.left, state, ctx);
  return entitlement?.balance === true ? entitlement : undefined;
}

/** `ok:x` for a state comparison or a whitelist; `okbal:x=map` for a balance check (needs a debit). */
function entitlementFact(entitlement: Entitlement): string {
  return entitlement.balance ? `okbal:${entitlement.owner}=${entitlement.map}` : `ok:${entitlement.owner}`;
}

/** Addresses proven stored/entitled when `test` evaluates to `outcome`. */
function provenBy(test: Expr, outcome: boolean, state: FlowState, ctx: FlowContext): Set<string> {
  const none = new Set<string>();
  if (test.kind === "unary" && test.op === "!") return provenBy(test.operand, !outcome, state, ctx);
  if (test.kind === "binary") {
    if (test.op === "&&" || test.op === "||") {
      const left = provenBy(test.left, outcome, state, ctx);
      const right = provenBy(test.right, outcome, state, ctx);
      if ((test.op === "&&") === outcome) return new Set([...left, ...right]);
      return new Set([...left].filter((name) => right.has(name)));
    }
    const equality = test.op === "==" || test.op === "===";
    if (equality || test.op === "!=" || test.op === "!==") {
      if (equality !== outcome) return none;
      const pick = (a: Expr, b: Expr): string | undefined => (comesFromState(b, state) ? factName(a, state) : undefined);
      const name = pick(test.left, test.right) ?? pick(test.right, test.left);
      return name === undefined ? none : new Set([`ok:${name}`]);
    }
    // balance >= amount (or the rejected balance < amount) entitles the owner of the balance.
    const op = outcome ? test.op : ({ "<": ">=", "<=": ">", ">": "<=", ">=": "<" } as Record<string, string>)[test.op];
    const onLeft = op === ">=" || op === ">";
    const balance = onLeft ? test.left : op === "<=" || op === "<" ? test.right : undefined;
    const limit = onLeft ? test.right : test.left;
    const strict = op === ">" || op === "<";
    const zero = limit.kind === "number" && Number(limit.raw) === 0;
    // `balance >= 0` and `balance >= -x` hold for an empty balance: they prove nothing.
    const vacuous = (zero && !strict) || (limit.kind === "unary" && limit.op === "-");
    let entitlement = balance && !vacuous ? entitlementOf(balance, state, ctx) : undefined;
    // `balance - amount >= 0`, directly or through a local, is the same check as `balance >= amount`.
    if (entitlement === undefined && balance && zero) entitlement = remainderOf(balance, state, ctx);
    return entitlement === undefined ? none : new Set([entitlementFact(entitlement)]);
  }
  if (test.kind === "ident") {
    const prefix = `${outcome ? "when" : "unless"}:${test.rustName ?? test.name}=`;
    const proven = [...state.facts].filter((fact) => fact.startsWith(prefix)).map((fact) => `ok:${fact.slice(prefix.length)}`);
    if (proven.length > 0) return new Set(proven);
  }
  if (outcome) {
    const entitlement = entitlementOf(test, state, ctx);
    if (entitlement !== undefined) return new Set([entitlementFact(entitlement)]);
    if (test.kind === "call" && test.callee.kind === "prop" && test.callee.name === "has" && test.callee.object.kind === "prop" && test.callee.object.object.kind === "this" && !state.dirty.has(test.callee.object.name)) {
      const key = test.args[0] ? factName(test.args[0], state) : undefined;
      // An entry in a Map of balances only says the address has one: it still needs the check and the debit.
      const field = test.callee.object.name;
      if (key !== undefined && !ctx.isNumericMapField(field) && ctx.amountFieldsOf(field).length === 0) return new Set([`ok:${key}`]);
    }
  }
  return none;
}

function settleTrust(state: FlowState): void {
  for (const fact of [...state.facts]) {
    if (!fact.startsWith("auth:")) continue;
    const signer = fact.slice(5);
    if (state.facts.has(`ok:${signer}`)) {
      state.facts.add("trusted");
      continue;
    }
    // A balance entitlement vouches only when the Map was debited for that same address on this path.
    const prefix = `okbal:${signer}=`;
    for (const balanceFact of state.facts) {
      if (balanceFact.startsWith(prefix) && state.facts.has(`debit:${balanceFact.slice(prefix.length)}=${signer}`)) {
        state.facts.add("trusted");
      }
    }
  }
}

function refineStates(test: Expr, outcome: boolean, states: FlowState[], ctx: FlowContext): FlowState[] {
  return states.map((state) => {
    const next = cloneState(state);
    for (const fact of provenBy(test, outcome, state, ctx)) next.facts.add(fact);
    settleTrust(next);
    return next;
  });
}

/** Records what a local holds now, dropping everything known about its previous value. */
function bindLocal(next: FlowState, name: string, value: Expr | undefined, before: FlowState, ctx: FlowContext): void {
  const mentions = (part: string): boolean => part === name || part.startsWith(`${name}.`);
  for (const fact of [...next.facts]) {
    if (fact === "trusted") continue;
    if (fact.slice(fact.indexOf(":") + 1).split("=").some(mentions)) next.facts.delete(fact);
  }
  if (!value) return;
  if (comesFromState(value, before)) next.facts.add(`state:${name}`);
  const alias = factName(value, before);
  if (alias !== undefined && !mentions(alias)) next.facts.add(`alias:${name}=${alias}`);
  const entitlement = entitlementOf(value, before, ctx);
  if (entitlement !== undefined && !mentions(entitlement.owner)) {
    next.facts.add(`ent:${name}=${entitlement.owner}`);
    next.facts.add(`${entitlement.balance ? "entmap" : "entwl"}:${name}=${entitlement.map}`);
  }
  for (const item of structBalances(value, before, ctx)) {
    if (mentions(item.owner)) continue;
    next.facts.add(`ent:${name}.${item.field}=${item.owner}`);
    next.facts.add(`entmap:${name}.${item.field}=${item.map}`);
  }
  const copyCredits = (source: string, target: string): void => {
    const prefix = `credit:${source}=`;
    for (const fact of before.facts) {
      if (!fact.startsWith(prefix)) continue;
      const [map, owner] = fact.slice(prefix.length).split("=");
      if (map !== undefined && owner !== undefined && !mentions(owner)) next.facts.add(`credit:${target}=${map}=${owner}`);
    }
  };
  if (value.kind === "binary" && value.op === "+") {
    for (const part of [value.left, value.right]) {
      const base = entitlementOf(part, before, ctx);
      if (base !== undefined && !mentions(base.owner)) next.facts.add(`credit:${name}=${base.map}=${base.owner}`);
      // `const nb = b + x; const nc = nb + 1n`: adding on top of a credited local is still a credit.
      if (part.kind === "ident") copyCredits(part.rustName ?? part.name, name);
    }
  }
  // `const nb = b + x; const nc = nb - 1n`: subtracting a little from a credited local is still
  // not a debit of the stored balance (the value written is at least the balance read).
  if (value.kind === "binary" && value.op === "-" && value.left.kind === "ident") {
    copyCredits(value.left.rustName ?? value.left.name, name);
  }
  // `const nb = b + x; const nc = nb * 2n` (`1n * nb`, `nb * 1n`): multiplying by a constant of at
  // least one never lowers the value, so the credit survives; dividing is only safe by one, and
  // multiplying by zero clears it.
  const atLeastOne = (node: Expr): boolean =>
    node.kind === "number" && Number.isInteger(Number(node.raw)) && Number(node.raw) >= 1;
  const byOne = (node: Expr): boolean => node.kind === "number" && Number(node.raw) === 1;
  if (value.kind === "binary" && value.op === "*") {
    if (value.left.kind === "ident" && atLeastOne(value.right)) {
      copyCredits(value.left.rustName ?? value.left.name, name);
    }
    if (value.right.kind === "ident" && atLeastOne(value.left)) {
      copyCredits(value.right.rustName ?? value.right.name, name);
    }
  }
  if (value.kind === "binary" && value.op === "/" && value.left.kind === "ident" && byOne(value.right)) {
    copyCredits(value.left.rustName ?? value.left.name, name);
  }
  // `const nb = b + x; const nc = nb`: the credit survives a second copy.
  if (value.kind === "ident") {
    const source = value.rustName ?? value.name;
    copyCredits(source, name);
    // `const n: St = {...}; const m: St = n`: each field's remainder survives the copy too.
    for (const fact of before.facts) {
      for (const kind of ["rem", "remmap"]) {
        const prefix = `${kind}:${source}.`;
        if (!fact.startsWith(prefix)) continue;
        const [field, subject] = fact.slice(prefix.length).split("=");
        if (field !== undefined && subject !== undefined && !mentions(subject)) next.facts.add(`${kind}:${name}.${field}=${subject}`);
      }
    }
  }
  const remainder = entitlement === undefined ? remainderOf(value, before, ctx) : undefined;
  if (remainder !== undefined && !mentions(remainder.owner)) {
    next.facts.add(`rem:${name}=${remainder.owner}`);
    next.facts.add(`remmap:${name}=${remainder.map}`);
  }
  if (value.kind === "bool" && !value.value) next.facts.add(`isfalse:${name}`);
  else {
    // `ok = true` proves what this path already proved; `ok = who == this.owner` proves the comparison.
    const proven = value.kind === "bool" ? before.facts : provenBy(value, true, before, ctx);
    for (const fact of proven) {
      if (fact.startsWith("ok:") && !mentions(fact.slice(3))) next.facts.add(`when:${name}=${fact.slice(3)}`);
    }
    // `bad = who != this.owner`: bad being false proves the comparison.
    if (value.kind !== "bool") {
      for (const fact of provenBy(value, false, before, ctx)) {
        if (fact.startsWith("ok:") && !mentions(fact.slice(3))) next.facts.add(`unless:${name}=${fact.slice(3)}`);
      }
    }
  }
  if (value.kind === "object") {
    for (const property of value.props) {
      const inner = factName(property.value, before);
      if (inner !== undefined && !mentions(inner)) next.facts.add(`alias:${name}.${property.name}=${inner}`);
      // `const n: St = { amt: s.amt - x, since: s.since }`: the object still holds the remainder.
      const rem = remainderOf(property.value, before, ctx);
      if (rem !== undefined && !mentions(rem.owner)) {
        next.facts.add(`rem:${name}.${property.name}=${rem.owner}`);
        next.facts.add(`remmap:${name}.${property.name}=${rem.map}`);
      }
    }
  }
}

/** State fields changed by `this.<field>.push/set(...)` inside the expression. */
function stateFieldsWritten(expr: Expr, ctx: FlowContext): string[] {
  const fields: string[] = [];
  walkExpr(expr, {
    onExpr: (node) => {
      if (node.kind !== "call" || node.callee.kind !== "prop") return;
      const target = node.callee.object;
      if (target.kind === "prop" && target.object.kind === "this" && ctx.isStateWrite(target.name, node.callee.name)) fields.push(target.name);
    },
  });
  return fields;
}

/**
 * `this.map.set(key, ...)` debits on this path: a balance entitlement is only trusted for the key
 * that is written (Y1: the debit must happen on the same path and for the signer's address).
 */
function stateDebits(expr: Expr, state: FlowState, ctx: FlowContext): string[] {
  const debits: string[] = [];
  walkExpr(expr, {
    onExpr: (node) => {
      if (node.kind !== "call" || node.callee.kind !== "prop" || node.callee.name !== "set") return;
      const target = node.callee.object;
      if (target.kind !== "prop" || target.object.kind !== "this" || !ctx.isMapField(target.name)) return;
      const key = node.args[0];
      const name = key ? factName(key, state) : undefined;
      const value = node.args[1];
      // Writing the balance back unchanged, or increased, is not a debit.
      if (value && isCredit(value, target.name, name, state, ctx)) return;
      if (value?.kind === "object" && name !== undefined) {
        for (const item of value.props) {
          const map = `${target.name}.${item.name}`;
          if (!isCredit(item.value, map, name, state, ctx)) debits.push(`debit:${map}=${name}`);
        }
      }
      // The new struct was built in a local first: `const n = { amt: s.amt - x, ... }`.
      if (value?.kind === "ident" && name !== undefined) {
        const local = value.rustName ?? value.name;
        for (const amountField of ctx.amountFieldsOf(target.name)) {
          const map = `${target.name}.${amountField}`;
          const owner = factValue(state, `rem:${local}.${amountField}=`);
          const source = factValue(state, `remmap:${local}.${amountField}=`);
          if (owner === name && source === map) debits.push(`debit:${map}=${name}`);
        }
      }
      if (name !== undefined) debits.push(`debit:${target.name}=${name}`);
    },
  });
  return debits;
}

/** `v.push(x)` / `v.set(i, x)` on a local Vec: it no longer holds only stored values. */
function dropMutatedLocals(expr: Expr, state: FlowState, before: FlowState): void {
  walkExpr(expr, {
    onExpr: (node) => {
      if (node.kind !== "call" || node.callee.kind !== "prop" || node.callee.object.kind !== "ident") return;
      if (node.callee.name !== "push" && node.callee.name !== "set") return;
      const value = node.args[node.args.length - 1];
      if (value && !comesFromState(value, before)) {
        state.facts.delete(`state:${node.callee.object.rustName ?? node.callee.object.name}`);
      }
    },
  });
}

function applyAuthFacts(expr: Expr, state: FlowState): void {
  walkExpr(expr, {
    onExpr: (node) => {
      if (node.kind !== "call" || node.callee.kind !== "prop" || node.callee.name !== "requireAuth") return;
      const signer = node.callee.object;
      if (comesFromState(signer, state)) state.facts.add("trusted");
      const name = factName(signer, state);
      if (name !== undefined) state.facts.add(`auth:${name}`);
    },
  });
  settleTrust(state);
}

/** SEP-41 methods whose argument at this index is the account that pays. */
const PAYER_INDEX: Record<string, number> = { transfer: 0, burn: 0, approve: 0, transfer_from: 1, burn_from: 1 };

/** Own funds may leave on this path and nobody stored in this contract vouched for it. */
function hasUntrustedPayout(expr: Expr, state: FlowState, ctx: FlowContext): boolean {
  if (!state.authorized || state.facts.has("trusted")) return false;
  // require_auth() on the contract's own address always fails, so a signer is never the contract.
  const maybeOwn = (source: Expr): boolean => {
    const name = factName(source, state);
    if (name !== undefined && state.facts.has(`auth:${name}`)) return false;
    return sourceMayBeOwn(source, state);
  };
  const paysOwnBalance = (amount: Expr | undefined): boolean => {
    const entitlement = amount ? entitlementOf(amount, state, ctx) : undefined;
    if (entitlement === undefined || !state.facts.has(`auth:${entitlement.owner}`)) return false;
    return !entitlement.balance || state.facts.has(`debit:${entitlement.map}=${entitlement.owner}`);
  };
  let found = false;
  walkExpr(expr, {
    onExpr: (node) => {
      if (found || node.kind !== "call") return;
      const callee = node.callee;
      if (callee.kind === "ident") {
        if (callee.name === "tokenTransfer" && node.args[1] && maybeOwn(node.args[1]) && !paysOwnBalance(node.args[3])) found = true;
        return;
      }
      if (callee.kind !== "prop" || callee.object.kind !== "ident") return;
      const clientName = ctx.clientHandles.get(callee.object.rustName ?? callee.object.name);
      if (!clientName || ctx.clientMethodIsView(clientName, callee.name)) return;
      if (paysOwnBalance(node.args[node.args.length - 1])) return;
      const index = PAYER_INDEX[callee.name];
      const payer = index === undefined ? undefined : node.args[index];
      if (payer && maybeOwn(payer)) found = true;
      const first = node.args[0];
      if (first) {
        walkExpr(first, {
          onExpr: (inner) => {
            if (isContractAddressExpr(inner, state)) found = true;
          },
        });
      }
    },
  });
  return found;
}

/** Applies the effects and any requireAuth() of one expression to a set of path states. */
function applyExprEffects(
  expr: Expr,
  states: FlowState[],
  ctx: FlowContext,
  inBranch: boolean,
): { states: FlowState[]; flags: FlowFlags } {
  const flags = emptyFlags();
  const effect = containsEffect(expr, ctx);
  const auth = containsRequireAuth(expr);
  if (effect) {
    flags.effectViolation = states.some((state) => !state.authorized) && !auth;
    flags.ownTransfer = states.some((state) => containsOwnFundsTransfer(expr, state, ctx));
    const payout = states.find((state) => hasUntrustedPayout(expr, state, ctx));
    if (payout) {
      flags.payoutViolation = true;
      const signer = [...payout.facts].find((fact) => fact.startsWith("auth:"));
      if (signer) flags.payoutParam = signer.slice(5);
    }
    flags.ownFundsViolation =
      !auth &&
      states.some((state) => !state.authorized && containsOwnFundsTransfer(expr, state, ctx));
    if (flags.effectViolation || flags.ownFundsViolation) {
      flags.reasons.add(inBranch ? "conditional" : "before-auth");
    }
  }
  const written = stateFieldsWritten(expr, ctx);
  const next = states.map((before) => {
    const state = cloneState(before);
    for (const field of written) {
      state.dirty.add(field);
      if (!before.facts.has("trusted")) flags.openWrites.add(field);
    }
    dropMutatedLocals(expr, state, before);
    for (const debit of stateDebits(expr, before, ctx)) state.facts.add(debit);
    settleTrust(state);
    if (!auth) return state;
    const authorized = cloneState(state);
    authorized.authorized = true;
    applyAuthFacts(expr, authorized);
    return authorized;
  });
  return { states: next, flags };
}

function analyzeBlock(
  stmts: Stmt[],
  incoming: FlowState[],
  ctx: FlowContext,
  inBranch: boolean,
): FlowResult {
  const flags = emptyFlags();
  let states = mergeStates(incoming);
  const breaks: FlowState[] = [];
  const continues: FlowState[] = [];
  for (const stmt of stmts) {
    if (states.length === 0) break;
    const result = analyzeStatement(stmt, states, ctx, inBranch);
    addFlags(flags, result);
    states = result.fall;
    breaks.push(...result.breaks);
    continues.push(...result.continues);
  }
  return { ...flags, fall: states, breaks, continues };
}

function loopResult(
  stmt: Extract<Stmt, { kind: "while" | "for" | "forOf" }>,
  incoming: FlowState[],
  ctx: FlowContext,
  inBranch: boolean,
): FlowResult {
  const flags = emptyFlags();
  let entry = mergeStates(incoming);
  const breaks: FlowState[] = [];
  // Fixed point over loop entries (auth / contractAddress taint can change per iteration).
  for (let iteration = 0; iteration < 256; iteration += 1) {
    let iterationFlags = emptyFlags();
    let bodyIn = entry;
    if (stmt.kind === "while" || stmt.kind === "for") {
      const test = applyExprEffects(stmt.test, entry, ctx, inBranch);
      addFlags(iterationFlags, test.flags);
      bodyIn = test.states;
    }
    let bodyResult: FlowResult;
    if (stmt.kind === "forOf") {
      const iterable = applyExprEffects(stmt.iterable, entry, ctx, inBranch);
      addFlags(iterationFlags, iterable.flags);
      const binding = stmt.rustName ?? stmt.name;
      const carries = stmt.elementType !== undefined && ctx.typeMayCarryAddress(stmt.elementType);
      const bodyEntry = iterable.states.map((state) => {
        const next = cloneState(state);
        bindLocal(next, binding, undefined, state, ctx);
        if (comesFromState(stmt.iterable, state)) next.facts.add(`state:${binding}`);
        if (carries) {
          next.contractLocals.delete(binding);
          next.maybeLocals.add(binding);
        }
        return next;
      });
      bodyResult = analyzeBlock(stmt.body, bodyEntry, ctx, true);
    } else {
      const bodyStates = analyzeBlock(stmt.body, bodyIn, ctx, true);
      bodyResult = bodyStates;
      if (stmt.kind === "for" && stmt.update) {
        const feed = mergeStates(bodyStates.fall, bodyStates.continues);
        const update = analyzeStatement(stmt.update, feed, ctx, true);
        addFlags(flags, update);
        bodyResult = {
          ...bodyStates,
          effectViolation: bodyStates.effectViolation || update.effectViolation,
          ownFundsViolation: bodyStates.ownFundsViolation || update.ownFundsViolation,
          ownTransfer: bodyStates.ownTransfer || update.ownTransfer,
          payoutViolation: bodyStates.payoutViolation || update.payoutViolation,
          openWrites: new Set([...bodyStates.openWrites, ...update.openWrites]),
          reasons: new Set([...bodyStates.reasons, ...update.reasons]),
          fall: update.fall,
          breaks: bodyStates.breaks,
          continues: [],
        };
        bodyResult.breaks.push(...update.breaks);
      }
    }
    addFlags(iterationFlags, bodyResult);
    addFlags(flags, iterationFlags);
    breaks.push(...bodyResult.breaks);
    const feed = mergeStates(bodyResult.fall, bodyResult.continues);
    const nextEntry = mergeStates(entry, feed);
    const same =
      nextEntry.length === entry.length &&
      nextEntry.every((state) => entry.some((candidate) => stateKey(candidate) === stateKey(state)));
    entry = nextEntry;
    if (same) break;
  }
  const fall = mergeStates(entry, breaks, stmt.kind === "forOf" ? [] : []);
  // Exits via the condition use any entry state; breaks leave with their state.
  return { ...flags, fall, breaks: [], continues: [] };
}

function analyzeStatement(
  stmt: Stmt,
  incoming: FlowState[],
  ctx: FlowContext,
  inBranch: boolean,
): FlowResult {
  const flags = emptyFlags();
  const empty = (): FlowResult => ({ ...flags, fall: [], breaks: [], continues: [] });
  switch (stmt.kind) {
    case "var": {
      const init = applyExprEffects(stmt.init, incoming, ctx, inBranch);
      addFlags(flags, init.flags);
      const localName = stmt.rustName ?? stmt.name;
      const fall = init.states.map((state) => {
        const next = cloneState(state);
        const definite = isContractAddressExpr(stmt.init, state) || containsOwnFundsAlias(stmt.init, state);
        const maybe = !definite && (isMaybeOwnExpr(stmt.init, state) || containsOwnRef(stmt.init, state));
        next.contractLocals.delete(localName);
        next.maybeLocals.delete(localName);
        if (definite) next.contractLocals.add(localName);
        else if (maybe) next.maybeLocals.add(localName);
        bindLocal(next, localName, stmt.init, state, ctx);
        return next;
      });
      return { ...flags, fall, breaks: [], continues: [] };
    }
    case "expr": {
      const result = applyExprEffects(stmt.expr, incoming, ctx, inBranch);
      addFlags(flags, result.flags);
      return { ...flags, fall: result.states, breaks: [], continues: [] };
    }
    case "assign": {
      if (stmt.target.kind === "state") {
        const value = applyExprEffects(stmt.value, incoming, ctx, inBranch);
        addFlags(flags, value.flags);
        flags.effectViolation = flags.effectViolation || incoming.some((state) => !state.authorized);
        flags.ownTransfer = flags.ownTransfer || incoming.some((state) => containsOwnFundsTransfer(stmt.value, state, ctx));
        if (flags.effectViolation) flags.reasons.add(inBranch ? "conditional" : "before-auth");
        const field = stmt.target.name;
        const written = value.states.map((state) => {
          const next = cloneState(state);
          if (comesFromState(stmt.value, state)) next.dirty.delete(field);
          else {
            next.dirty.add(field);
            if (!state.facts.has("trusted")) flags.openWrites.add(field);
          }
          return next;
        });
        return { ...flags, fall: written, breaks: [], continues: [] };
      }
      const value = applyExprEffects(stmt.value, incoming, ctx, inBranch);
      addFlags(flags, value.flags);
      const targetName = stmt.target.rustName ?? stmt.target.name;
      const fall = value.states.map((state) => {
        const next = cloneState(state);
        const definite = isContractAddressExpr(stmt.value, state) || containsOwnFundsAlias(stmt.value, state);
        const maybe = !definite && (isMaybeOwnExpr(stmt.value, state) || containsOwnRef(stmt.value, state));
        next.contractLocals.delete(targetName);
        next.maybeLocals.delete(targetName);
        if (definite) next.contractLocals.add(targetName);
        else if (maybe) next.maybeLocals.add(targetName);
        bindLocal(next, targetName, stmt.value, state, ctx);
        return next;
      });
      return { ...flags, fall, breaks: [], continues: [] };
    }
    case "return": {
      if (incoming.some((state) => !state.authorized)) flags.unauthorizedExit = true;
      if (stmt.value) {
        const value = applyExprEffects(stmt.value, incoming, ctx, inBranch);
        addFlags(flags, value.flags);
        if (incoming.some((state) => !state.authorized) && containsEffect(stmt.value, ctx) && !containsRequireAuth(stmt.value)) {
          if (!flags.effectViolation) {
            flags.effectViolation = true;
            flags.reasons.add(inBranch ? "conditional" : "before-auth");
          }
        }
      }
      return empty();
    }
    case "throw":
      if (incoming.some((state) => !state.authorized)) flags.unauthorizedExit = true;
      return empty();
    case "if": {
      const test = applyExprEffects(stmt.test, incoming, ctx, inBranch);
      addFlags(flags, test.flags);
      const guard = contractAddressGuard(stmt.test);
      const whenTrue = refineStates(stmt.test, true, test.states, ctx);
      const whenFalse = refineStates(stmt.test, false, test.states, ctx);
      if (guard !== undefined) {
        // Then runs when (x == contractAddress()) for equal guards, or when x != contractAddress()
        // for not-equal guards. Refine x on the branch where it is proven not to be the contract.
        const refined = test.states.map((state) => {
          const next = cloneState(state);
          next.contractLocals.delete(guard.local);
          next.maybeLocals.delete(guard.local);
          return next;
        });
        const thenStates = guard.equal ? test.states : refined;
        const elseStates = guard.equal ? refined : test.states;
        const thenResult = analyzeBlock(stmt.then, thenStates, ctx, true);
        addFlags(flags, thenResult);
        const elseResult = stmt.else
          ? analyzeBlock(stmt.else, elseStates, ctx, true)
          : { ...emptyFlags(), fall: elseStates, breaks: [], continues: [] };
        addFlags(flags, elseResult);
        return {
          ...flags,
          fall: mergeStates(thenResult.fall, elseResult.fall),
          breaks: [...thenResult.breaks, ...elseResult.breaks],
          continues: [...thenResult.continues, ...elseResult.continues],
        };
      }
      const thenResult = analyzeBlock(stmt.then, whenTrue, ctx, true);
      addFlags(flags, thenResult);
      const elseResult = stmt.else
        ? analyzeBlock(stmt.else, whenFalse, ctx, true)
        : { ...emptyFlags(), fall: whenFalse, breaks: [], continues: [] };
      addFlags(flags, elseResult);
      return {
        ...flags,
        fall: mergeStates(thenResult.fall, elseResult.fall),
        breaks: [...thenResult.breaks, ...elseResult.breaks],
        continues: [...thenResult.continues, ...elseResult.continues],
      };
    }
    case "while":
    case "for": {
      if (stmt.kind === "for" && stmt.init) {
        const init = analyzeStatement(stmt.init, incoming, ctx, inBranch);
        addFlags(flags, init);
        const loop = loopResult(stmt as Extract<Stmt, { kind: "while" | "for" | "forOf" }>, init.fall, ctx, inBranch);
        addFlags(flags, loop);
        return { ...flags, fall: loop.fall, breaks: [], continues: [] };
      }
      const loop = loopResult(stmt as Extract<Stmt, { kind: "while" | "for" | "forOf" }>, incoming, ctx, inBranch);
      addFlags(flags, loop);
      return { ...flags, fall: loop.fall, breaks: [], continues: [] };
    }
    case "forOf": {
      const loop = loopResult(stmt, incoming, ctx, inBranch);
      addFlags(flags, loop);
      return { ...flags, fall: loop.fall, breaks: [], continues: [] };
    }
    case "switch": {
      const selector = applyExprEffects(stmt.selector, incoming, ctx, inBranch);
      addFlags(flags, selector.flags);
      const falls: FlowState[][] = [];
      const breaks: FlowState[] = [];
      const continues: FlowState[] = [];
      for (const item of stmt.cases) {
        // Payload bindings come from the caller: their origin is unknown (Address-like bindings
        // become maybe-locals so they are treated as possible contract funds).
        const names = item.bindingNames ?? item.bindings;
        const armEntry = selector.states.map((state) => {
          const next = cloneState(state);
          names.forEach((binding, index) => {
            if (binding === "_") return;
            bindLocal(next, binding, undefined, state, ctx);
            if (comesFromState(stmt.selector, state)) next.facts.add(`state:${binding}`);
            const bindingType = item.bindingTypes?.[index];
            next.contractLocals.delete(binding);
            if (
              bindingType !== undefined
                ? ctx.typeMayCarryAddress(bindingType)
                : ctx.isAddressTyped({ kind: "ident", name: binding } as Expr)
            ) {
              next.maybeLocals.add(binding);
            }
          });
          return next;
        });
        const arm = analyzeBlock(item.body, armEntry, ctx, true);
        addFlags(flags, arm);
        falls.push(arm.fall);
        breaks.push(...arm.breaks);
        continues.push(...arm.continues);
      }
      if (stmt.defaultBody) {
        const arm = analyzeBlock(stmt.defaultBody, selector.states, ctx, true);
        addFlags(flags, arm);
        falls.push(arm.fall);
        breaks.push(...arm.breaks);
        continues.push(...arm.continues);
      }
      return { ...flags, fall: mergeStates(...falls), breaks, continues };
    }
    case "break":
      return { ...flags, fall: [], breaks: mergeStates(incoming), continues: [] };
    case "continue":
      return { ...flags, fall: [], breaks: [], continues: mergeStates(incoming) };
    default:
      return empty();
  }
}

function analyzeMethodFlow(method: MethodDecl, ctx: FlowContext): FlowFlags {
  const addressParams = method.params
    .filter((param) => ctx.typeMayCarryAddress(param.type))
    .map((param) => param.name);
  const result = analyzeBlock(
    method.body,
    [
      {
        authorized: false,
        contractLocals: new Set<string>(),
        maybeLocals: new Set<string>(addressParams),
        facts: new Set<string>(),
        dirty: new Set<string>(),
      },
    ],
    ctx,
    false,
  );
  if (result.fall.some((state) => !state.authorized)) result.unauthorizedExit = true;
  return result;
}

/** Wraps a value expression that copies a contractAddress-holding local (e.g. wrapped calls). */
function containsOwnFundsAlias(expr: Expr, state: FlowState): boolean {
  if (expr.kind === "ident") return state.contractLocals.has(expr.rustName ?? expr.name);
  return false;
}

/** True when the expression is contractAddress() or a local that holds it. */
function isOwnAddressExpr(expr: Expr, ownLocals: Set<string>): boolean {
  if (isContractAddressCall(expr)) return true;
  return expr.kind === "ident" && ownLocals.has(expr.rustName ?? expr.name);
}

/** True when the expression contains contractAddress() or a local that holds it (struct/Vec literals). */
function carriesOwnAddress(
  expr: Expr,
  ownLocals: Set<string>,
  ownAggregates: Set<string>,
): boolean {
  let found = false;
  walkExpr(expr, {
    onExpr: (node) => {
      if (node.kind === "ident") {
        const name = node.rustName ?? node.name;
        if (ownLocals.has(name) || ownAggregates.has(name)) found = true;
        return;
      }
      if (isContractAddressCall(node)) found = true;
    },
  });
  return found;
}

/**
 * A transfer out of this contract: `tokenTransfer(token, own, ...)` or a non-view @client call that
 * receives our own address directly, through a local that holds it, or inside a struct/Vec literal.
 */
function sendsOwnFunds(
  expr: Expr,
  ownLocals: Set<string>,
  ownAggregates: Set<string>,
  ctx: FlowContext,
): boolean {
  if (expr.kind !== "call") return false;
  const callee = expr.callee;
  if (callee.kind === "ident") {
    if (callee.name !== "tokenTransfer") return false;
    const source = expr.args[1];
    return source !== undefined && isOwnAddressExpr(source, ownLocals);
  }
  if (callee.kind !== "prop" || callee.object.kind !== "ident") return false;
  const handle = callee.object.rustName ?? callee.object.name;
  const clientName = ctx.clientHandles.get(handle);
  if (!clientName || ctx.clientMethodIsView(clientName, callee.name)) return false;
  // Only the first argument (the source by convention): `token.transfer(from, contractAddress(), x)`
  // deposits into the contract and must not be mistaken for a payout.
  const first = expr.args[0];
  if (first === undefined) return false;
  if (first.kind === "object" || first.kind === "array") {
    return carriesOwnAddress(first, ownLocals, ownAggregates);
  }
  if (first.kind === "ident" && ownAggregates.has(first.rustName ?? first.name)) return true;
  return isOwnAddressExpr(first, ownLocals);
}

/** R3/R5 heuristic: authorizing a caller-chosen parameter before a state write or an own-funds transfer. */
interface AuthParamFinding {
  param: string;
  /** The effect is a transfer out of the contract (a security warning, not merely advisory). */
  funds: boolean;
}

function authParamFinding(
  method: MethodDecl,
  fields: Map<string, StateField>,
  ctx: FlowContext,
): AuthParamFinding | undefined {
  const addressParams = method.params.filter(
    (param) => param.type.name === "Address" || param.type.name === MUXED_ADDRESS,
  );
  if (addressParams.length === 0) return undefined;
  const paramNames = new Set(addressParams.map((param) => param.name));
  const authorized = new Set<string>();
  const stateAliases = new Set<string>();
  const ownLocals = new Set<string>();
  const ownAggregates = new Set<string>();
  // Locals that alias an Address parameter (`const who = to`): `who.requireAuth()` authorizes `to`.
  const paramAliases = new Map<string, string>();
  let writesScalarState = false;
  let sendsFunds = false;
  let mapKeyedByParam = false;
  let stateAuth = false;

  /** The Address parameter a name stands for: the parameter itself or a local alias of it. */
  const paramOf = (name: string): string | undefined => {
    if (paramNames.has(name)) return name;
    return paramAliases.get(name);
  };
  /** Same for an expression: a name, or `to.address()` on a MuxedAddress parameter. */
  const paramOfExpr = (expr: Expr): string | undefined => {
    const source = muxedSource(expr) ?? expr;
    return source.kind === "ident" ? paramOf(source.name) : undefined;
  };
  const isStateExpr = (expr: Expr): boolean => {
    if (expr.kind === "prop" && !expr.enumOf && expr.object.kind === "this") return true;
    if (expr.kind === "ident") return stateAliases.has(expr.rustName ?? expr.name);
    return false;
  };
  const mentionsParam = (expr: Expr): string | undefined => {
    let name: string | undefined;
    walkExpr(expr, {
      onExpr: (node) => {
        if (name !== undefined || node.kind !== "ident") return;
        const param = paramOf(node.name);
        if (param !== undefined) name = param;
      },
    });
    return name;
  };

  // Pass 1: aliases of state fields, locals holding contractAddress(), authorized parameters,
  // scalar writes, own-funds transfers and Map writes keyed by an authorized parameter.
  walkStatements(method.body, {
    onStmt: (stmt) => {
      if (stmt.kind === "var" || stmt.kind === "assign") {
        const init = stmt.kind === "var" ? stmt.init : stmt.target.kind === "state" ? undefined : stmt.value;
        const targetName =
          stmt.kind === "var" ? (stmt.rustName ?? stmt.name) : stmt.target.kind === "state" ? undefined : (stmt.target.rustName ?? stmt.target.name);
        if (targetName !== undefined && init !== undefined) {
          if (init.kind === "prop" && !init.enumOf && init.object.kind === "this") stateAliases.add(targetName);
          if (init.kind === "ident" && stateAliases.has(init.rustName ?? init.name)) stateAliases.add(targetName);
          // contractAddress() holders lose the mark when reassigned to anything else (W2).
          if (isOwnAddressExpr(init, ownLocals)) {
            ownLocals.add(targetName);
            ownAggregates.delete(targetName);
          } else if (
            init.kind === "object" || init.kind === "array"
              ? carriesOwnAddress(init, ownLocals, ownAggregates)
              : init.kind === "ident" && ownAggregates.has(init.rustName ?? init.name)
          ) {
            ownAggregates.add(targetName);
            ownLocals.delete(targetName);
          } else {
            ownLocals.delete(targetName);
            ownAggregates.delete(targetName);
          }
          // Alias of an Address parameter (add-only, so a sibling block redeclaring the same name
          // cannot drop a real alias).
          const aliasOf = paramOfExpr(init);
          const declared = stmt.kind === "var" ? stmt.name : stmt.target.kind === "local" ? stmt.target.name : undefined;
          if (aliasOf !== undefined && declared !== undefined) paramAliases.set(declared, aliasOf);
        }
      }
      if (stmt.kind === "assign" && stmt.target.kind === "state") {
        const field = fields.get(stmt.target.name);
        if (field && !isMap(field.type) && !isVec(field.type)) writesScalarState = true;
      }
    },
    onExpr: (expr) => {
      if (sendsOwnFunds(expr, ownLocals, ownAggregates, ctx)) sendsFunds = true;
      if (expr.kind !== "call" || expr.callee.kind !== "prop") return;
      const callee = expr.callee;
      if (callee.name === "requireAuth" && isStateExpr(callee.object)) stateAuth = true;
      if (callee.name === "requireAuth") {
        const param = paramOfExpr(callee.object);
        if (param !== undefined) authorized.add(param);
      }
      if (
        callee.object.kind === "prop" &&
        callee.object.object.kind === "this" &&
        callee.name === "set"
      ) {
        const field = fields.get(callee.object.name);
        if (field && isMap(field.type)) {
          const key = expr.args[0];
          const keyParam = key ? mentionsParam(key) : undefined;
          if (keyParam !== undefined && paramNames.has(keyParam)) mapKeyedByParam = true;
        }
      }
    },
  });
  // Authorizing state (owner/admin) is the intended pattern; @public is handled by the caller.
  if (authorized.size === 0 || stateAuth) return undefined;
  if (!sendsFunds) {
    if (!writesScalarState || mapKeyedByParam) return undefined;
  }

  // Pass 2: is there a comparison between an authorized parameter and state that actually guards?
  const containsEffect = (stmts: Stmt[]): boolean => {
    let found = false;
    walkStatements(stmts, {
      onStmt: (stmt) => {
        if (stmt.kind === "assign" && stmt.target.kind === "state") {
          const field = fields.get(stmt.target.name);
          if (field && !isMap(field.type) && !isVec(field.type)) found = true;
        }
      },
      onExpr: (expr) => {
        if (sendsOwnFunds(expr, ownLocals, ownAggregates, ctx)) found = true;
      },
    });
    return found;
  };
  const branchExits = (stmts: Stmt[]): boolean => {
    const last = stmts[stmts.length - 1];
    if (!last) return false;
    if (last.kind === "throw" || last.kind === "return") return true;
    if (last.kind === "if" && last.else) return branchExits(last.then) && branchExits(last.else);
    return false;
  };
  const compareParamState = (expr: Expr): { param: string; equal: boolean } | undefined => {
    if (expr.kind !== "binary") return undefined;
    if (expr.op !== "==" && expr.op !== "!=" && expr.op !== "===" && expr.op !== "!==") return undefined;
    const equal = expr.op === "==" || expr.op === "===";
    const leftParam = paramOfExpr(expr.left);
    if (leftParam !== undefined && isStateExpr(expr.right)) {
      if (!authorized.has(leftParam)) return undefined;
      return { param: leftParam, equal };
    }
    const rightParam = paramOfExpr(expr.right);
    if (rightParam !== undefined && isStateExpr(expr.left)) {
      if (!authorized.has(rightParam)) return undefined;
      return { param: rightParam, equal };
    }
    return undefined;
  };
  let guarded = false;
  walkStatements(method.body, {
    onStmt: (stmt) => {
      if (stmt.kind !== "if" || guarded) return;
      const comparison = compareParamState(stmt.test);
      if (!comparison) return;
      if (!comparison.equal) {
        // if (who != state) { throw/return; } protects everything after it.
        if (branchExits(stmt.then)) guarded = true;
      } else {
        // if (who == state) { writes } else { throw/return; } or a positive guard around effects.
        if (stmt.else && branchExits(stmt.else)) guarded = true;
        else if (containsEffect(stmt.then) && !(stmt.else && containsEffect(stmt.else))) {
          guarded = true;
        }
      }
    },
  });
  if (guarded) return undefined;
  return { param: [...authorized][0] as string, funds: sendsFunds };
}

export function validate(ast: SubsetAST): Diagnostic[] {
  const validator = new Validator(ast);
  validator.run();
  return validator.diagnostics;
}

class Validator {
  readonly diagnostics: Diagnostic[] = [];
  private contractName: string | undefined;
  private readonly enums = new Map<string, UserEnumDecl>();
  private readonly clients = new Map<string, ClientDecl>();
  private readonly structs = new Map<string, StructDecl>();
  private readonly events = new Map<string, EventDecl>();
  private readonly fields = new Map<string, StateField>();
  private readonly methods = new Map<string, MethodDecl>();
  private readonly errorVariants = new Set<string>();
  private hasErrorEnum = false;

  constructor(private readonly ast: SubsetAST) {}

  private error(code: string, at: Position, message: string): void {
    this.push(code, "error", at, message);
  }

  private warn(code: string, at: Position, message: string): void {
    this.push(code, "warning", at, message);
  }

  private push(code: string, severity: Severity, at: Position, message: string): void {
    this.diagnostics.push({
      code,
      severity,
      message,
      file: this.ast.file,
      line: at.line,
      col: at.col,
    });
  }

  run(): void {
    this.validateErrorEnums();
    this.validateEnums();
    this.registerClients();
    this.validateStructs();
    this.validateEvents();
    this.validateGeneratedNameCollisions();
    this.validateUnionPayloads();
    this.validateClientSignatures();
    if (!this.ast.contract) {
      this.error("TSB010", { line: 1, col: 1 }, "missing @contract class");
      return;
    }
    this.validateContract(this.ast.contract);
  }

  // ---------- declarations ----------

  private nameLength(name: string, at: Position, what: string): void {
    if (name.length > MAX_NAME) {
      this.error(
        "TSB005",
        at,
        `${what} '${name}' is ${name.length} characters long; the limit is ${MAX_NAME}`,
      );
    }
    if (!RUST_IDENTIFIER.test(name)) {
      this.error(
        "TSB026",
        at,
        `${what} '${name}' is not a valid Rust identifier (use letters, digits and _)`,
      );
    } else if (RUST_KEYWORDS.has(name)) {
      this.error("TSB026", at, `${what} '${name}' is a reserved Rust keyword`);
    } else if (RESERVED_IDENTIFIERS.has(name)) {
      this.error(
        "TSB026",
        at,
        `${what} '${name}' conflicts with a compiler-generated Rust name`,
      );
    } else if (name.startsWith("__")) {
      this.error(
        "TSB026",
        at,
        `${what} '${name}' is reserved: names starting with '__' are generated by the compiler`,
      );
    }
  }

  /** A value identifier must not collide with the contract name or any declared type. */
  private valueName(name: string, at: Position, what: string): void {
    this.nameLength(name, at, what);
    if (this.contractName && name === this.contractName) {
      this.error("TSB026", at, `${what} '${name}' conflicts with the contract name`);
      return;
    }
    if (
      this.structs.has(name) ||
      this.enums.has(name) ||
      this.clients.has(name) ||
      this.events.has(name)
    ) {
      this.error("TSB026", at, `${what} '${name}' conflicts with the type '${name}'`);
    }
  }

  /** Allocates a Rust local name unique within the method (q, q_2, q_3, ...). */
  private allocateRustName(state: FnState, base: string): string {
    let candidate = base;
    let suffix = 2;
    while (state.usedRustNames.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    state.usedRustNames.add(candidate);
    return candidate;
  }

  /** Runs `body` in a fresh local scope: declarations inside never leak out. */
  private withScope(state: FnState, body: () => void): void {
    const saved = state.locals;
    state.locals = new Map(saved);
    try {
      body();
    } finally {
      state.locals = saved;
    }
  }

  private validateErrorEnums(): void {
    if (this.ast.errorEnums.length > 1) {
      this.error(
        "TSB001",
        this.ast.errorEnums[1] as Position,
        "only one @error enum is supported",
      );
    }
    const decl = this.ast.errorEnums[0];
    if (!decl) return;
    this.hasErrorEnum = true;
    if (decl.name !== "Error") {
      this.error(
        "TSB006",
        decl,
        `the @error enum must be named 'Error' so 'throw Error.<Variant>' resolves (found '${decl.name}')`,
      );
    }
    this.nameLength(decl.name, decl, "type");
    const names = new Set<string>();
    const values = new Set<number>();
    for (const variant of decl.variants) {
      this.nameLength(variant.name, variant, "error variant");
      if (names.has(variant.name)) {
        this.error("TSB015", variant, `duplicate error variant '${variant.name}'`);
      }
      names.add(variant.name);
      if (variant.value === undefined) {
        this.error(
          "TSB016",
          variant,
          `error '${variant.name}' needs an explicit integer value (starting at 1)`,
        );
        continue;
      }
      if (!Number.isInteger(variant.value) || variant.value < 1) {
        this.error("TSB016", variant, `error '${variant.name}' must have a value >= 1`);
        continue;
      }
      if (values.has(variant.value)) {
        this.error(
          "TSB016",
          variant,
          `error value ${variant.value} is used more than once`,
        );
        continue;
      }
      values.add(variant.value);
      this.errorVariants.add(variant.name);
    }
  }

  private validateTypeRef(type: TypeRef, at: Position, where: string): boolean {
    if (this.clients.has(type.name)) {
      this.error(
        "TSB019",
        at,
        `client type '${type.name}' can only be a local handle: const c: ${type.name} = clientAt(${type.name}, address)`,
      );
      return false;
    }
    if (type.name === "Result") {
      this.error(
        "TSB023",
        at,
        `Result<T> can only be a local variable produced by tryCall (got it in ${where})`,
      );
      return false;
    }
    if (type.name === "InvokeError") {
      this.error(
        "TSB023",
        at,
        `InvokeError only appears as the binding of 'case Result.Err(err)' (got it in ${where})`,
      );
      return false;
    }
    if (isMap(type)) {
      if (type.args.length !== 2) {
        this.error("TSB007", at, `Map needs exactly two type arguments in ${where}`);
        return false;
      }
      const key = type.args[0] as TypeRef;
      const value = type.args[1] as TypeRef;
      if (!this.isMapKey(key)) {
        this.error(
          "TSB007",
          at,
          `Map keys must be scalar types or structs of scalar fields (got ${describe(key)}) in ${where}`,
        );
        return false;
      }
      if (value.name === "Result" || value.name === "InvokeError") {
        this.error("TSB023", at, `${describe(value)} cannot be stored in a Map in ${where}`);
        return false;
      }
      if (!this.isValueType(value)) {
        this.error("TSB002", at, `unknown Map value type '${describe(value)}' in ${where}`);
        return false;
      }
      if (isMap(value)) {
        this.error("TSB007", at, `nested Map values are not supported in ${where}`);
        return false;
      }
      if (isVec(value)) {
        return this.validateTypeRef(value, at, where);
      }
      return true;
    }
    if (isVec(type)) {
      if (type.args.length !== 1) {
        this.error("TSB007", at, `Vec needs exactly one type argument in ${where}`);
        return false;
      }
      const element = type.args[0] as TypeRef;
      if (this.clients.has(element.name)) {
        this.error("TSB019", at, `client type '${element.name}' cannot be a Vec element in ${where}`);
        return false;
      }
      if (element.name === "Result" || element.name === "InvokeError") {
        this.error("TSB023", at, `${describe(element)} cannot be a Vec element in ${where}`);
        return false;
      }
      if (element.name === "void" || isMap(element) || isVec(element) || !this.isValueType(element)) {
        this.error("TSB007", at, `invalid Vec element type '${describe(element)}' in ${where}`);
        return false;
      }
      return true;
    }
    if (type.name === MUXED_ADDRESS) {
      this.error(
        "TSB002",
        at,
        `MuxedAddress is only allowed as a contract method parameter (got it in ${where}); store and pass on to.address()`,
      );
      return false;
    }
    if (!this.isValueType(type)) {
      this.error("TSB002", at, `unknown type '${describe(type)}' in ${where}`);
      return false;
    }
    return true;
  }

  /** A Map key: a scalar, or a struct whose fields are all scalars (a composite key). */
  private isMapKey(type: TypeRef): boolean {
    if (isScalar(type)) return true;
    const struct = this.structs.get(type.name);
    return struct !== undefined && struct.fields.length > 0 && struct.fields.every((field) => isScalar(field.type));
  }

  private isValueType(type: TypeRef): boolean {
    if (isScalar(type)) return true;
    if (type.name === "void") return true;
    if (isVec(type)) return true;
    if (this.enums.has(type.name)) return true;
    if (this.structs.has(type.name)) return true;
    if (this.events.has(type.name)) return true;
    return false;
  }

  private validateEnums(): void {
    for (const decl of this.ast.enums) {
      this.nameLength(decl.name, decl, "type");
      if (RESERVED_TYPES.has(decl.name) || decl.name === "Error") {
        this.error("TSB002", decl, `'${decl.name}' is a reserved type name`);
        continue;
      }
      if (this.enums.has(decl.name)) {
        this.error("TSB015", decl, `duplicate type '${decl.name}'`);
        continue;
      }
      this.enums.set(decl.name, decl);
    }
    for (const decl of this.ast.enums) {
      if (this.enums.get(decl.name) !== decl) continue;
      if (decl.variants.length === 0) {
        this.error("TSB018", decl, `enum '${decl.name}' needs at least one variant`);
        continue;
      }
      const seen = new Set<string>();
      for (const variant of decl.variants) {
        this.nameLength(variant.name, variant, "enum variant");
        if (seen.has(variant.name)) {
          this.error("TSB015", variant, `duplicate variant '${variant.name}'`);
        }
        seen.add(variant.name);
      }
    }
  }

  private validateStructs(): void {
    const allNames = new Set<string>();
    for (const struct of this.ast.structs) {
      this.nameLength(struct.name, struct, "type");
      if (RESERVED_TYPES.has(struct.name)) {
        this.error("TSB002", struct, `'${struct.name}' is a reserved type name`);
        continue;
      }
      if (
        allNames.has(struct.name) ||
        this.enums.has(struct.name) ||
        this.clients.has(struct.name)
      ) {
        this.error("TSB015", struct, `duplicate type '${struct.name}'`);
        continue;
      }
      allNames.add(struct.name);
      this.structs.set(struct.name, struct);
    }
    for (const struct of this.ast.structs) {
      if (!this.structs.has(struct.name)) continue;
      const seen = new Set<string>();
      for (const field of struct.fields) {
        this.nameLength(field.name, field, "field");
        if (seen.has(field.name)) {
          this.error("TSB015", field, `duplicate field '${field.name}'`);
        }
        seen.add(field.name);
        if (isMap(field.type)) {
          this.error(
            "TSB007",
            field,
            `Map is only allowed on @persistent state fields, not on struct '${struct.name}'`,
          );
          continue;
        }
        if (field.type.name === struct.name) {
          this.error("TSB002", field, `recursive field '${struct.name}.${field.name}' is not supported`);
          continue;
        }
        this.validateTypeRef(field.type, field, `struct '${struct.name}'`);
      }
    }
  }

  /** User types must not collide with the structs generated for @client interfaces. */
  private validateGeneratedNameCollisions(): void {
    const generated = new Map<string, string>();
    for (const client of this.ast.clients) generated.set(`${client.name}Client`, client.name);
    const declared = [
      ...this.ast.enums,
      ...this.ast.clients,
      ...this.ast.structs,
      ...this.ast.events,
      ...(this.ast.contract ? [this.ast.contract] : []),
    ];
    for (const decl of declared) {
      const owner = generated.get(decl.name);
      if (owner !== undefined) {
        this.error(
          "TSB026",
          { line: decl.line, col: decl.col },
          `type '${decl.name}' conflicts with the client struct generated for '@client ${owner}'`,
        );
      }
    }
  }

  /** Validates @union payloads once structs, enums and events are all registered. */
  private validateUnionPayloads(): void {
    for (const decl of this.ast.enums) {
      if (this.enums.get(decl.name) !== decl) continue;
      for (const variant of decl.variants) {
        const seen = new Set<string>();
        for (const field of variant.payload) {
          this.nameLength(field.name, field, "field");
          if (seen.has(field.name)) {
            this.error("TSB015", field, `duplicate field '${field.name}'`);
          }
          seen.add(field.name);
          if (isMap(field.type)) {
            this.error(
              "TSB007",
              field,
              `Map is not allowed in union variant '${decl.name}.${variant.name}'`,
            );
            continue;
          }
          if (field.type.name === "void") {
            this.error("TSB002", field, "a payload field cannot be void");
            continue;
          }
          if (field.type.name === decl.name) {
            this.error(
              "TSB002",
              field,
              `recursive field '${decl.name}.${field.name}' is not supported`,
            );
            continue;
          }
          this.validateTypeRef(field.type, field, `union variant '${decl.name}.${variant.name}'`);
        }
      }
    }
    this.rejectStructCycles();
  }

  /** Supertype fields used to detect struct/enum cycles (which have no finite Rust size). */
  private supertypeFields(name: string): TypeRef[] {
    const struct = this.structs.get(name);
    if (struct) return struct.fields.map((field) => field.type);
    const decl = this.enums.get(name);
    if (decl) {
      return decl.variants.flatMap((variant) => variant.payload.map((field) => field.type));
    }
    return [];
  }

  /** Structs can reference other structs, but a cycle has no finite Rust value. */
  private rejectStructCycles(): void {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (name: string, trail: string[]): void => {
      if (visited.has(name)) return;
      if (!this.structs.has(name) && !this.enums.has(name)) return;
      if (visiting.has(name)) {
        const start = trail.indexOf(name);
        const cycle = [...trail.slice(start), name].join(" -> ");
        const at = this.structs.get(name) ?? this.enums.get(name);
        if (at) this.error("TSB002", at, `recursive type cycle '${cycle}' is not supported`);
        return;
      }
      visiting.add(name);
      for (const type of this.supertypeFields(name)) {
        if (type.name === name) continue; // already reported as a recursive field
        visit(type.name, [...trail, name]);
      }
      visiting.delete(name);
      visited.add(name);
    };
    for (const name of [...this.structs.keys(), ...this.enums.keys()]) {
      visit(name, []);
    }
  }

  private validateEvents(): void {
    const seenEvents = new Set<string>();
    for (const event of this.ast.events) {
      this.nameLength(event.name, event, "event");
      if (RESERVED_TYPES.has(event.name)) {
        this.error("TSB002", event, `'${event.name}' is a reserved type name`);
        continue;
      }
      if (
        this.structs.has(event.name) ||
        this.enums.has(event.name) ||
        this.clients.has(event.name) ||
        seenEvents.has(event.name)
      ) {
        this.error("TSB015", event, `duplicate type '${event.name}'`);
        continue;
      }
      seenEvents.add(event.name);
      this.events.set(event.name, event);
      const seen = new Set<string>();
      for (const field of event.fields) {
        this.nameLength(field.name, field, "event field");
        if (seen.has(field.name)) {
          this.error("TSB015", field, `duplicate event field '${field.name}'`);
        }
        seen.add(field.name);
        if (isMap(field.type)) {
          this.error("TSB007", field, `Map is not allowed in event '${event.name}'`);
          continue;
        }
        if (!this.validateTypeRef(field.type, field, `event '${event.name}'`)) continue;
        if (field.optional === true && !OPTIONAL_EVENT_TYPES.has(field.type.name)) {
          this.error(
            "TSB012",
            field,
            `optional event field '${field.name}' must be a number, bool or string: Address and Symbol fields are topics and are always present`,
          );
        }
      }
    }
  }

  private isClientType(type: TypeRef): boolean {
    return this.clients.has(type.name);
  }

  private registerClients(): void {
    for (const decl of this.ast.clients) {
      this.nameLength(decl.name, decl, "type");
      if (RESERVED_TYPES.has(decl.name) || decl.name === "Error") {
        this.error("TSB002", decl, `'${decl.name}' is a reserved type name`);
        continue;
      }
      if (this.enums.has(decl.name) || this.clients.has(decl.name)) {
        this.error("TSB015", decl, `duplicate type '${decl.name}'`);
        continue;
      }
      this.clients.set(decl.name, decl);
    }
  }

  private validateClientSignatures(): void {
    for (const decl of this.ast.clients) {
      if (this.clients.get(decl.name) !== decl) continue;
      if (decl.methods.length === 0) {
        this.error("TSB019", decl, `@client interface '${decl.name}' needs at least one method`);
        continue;
      }
      const seen = new Set<string>();
      for (const method of decl.methods) {
        this.nameLength(method.name, method, "client method");
        if (seen.has(method.name)) {
          this.error("TSB015", method, `duplicate client method '${method.name}'`);
          continue;
        }
        seen.add(method.name);
        for (const param of method.params) {
          this.nameLength(param.name, param, "parameter");
          if (this.isClientType(param.type)) {
            this.error(
              "TSB019",
              param,
              `client type '${param.type.name}' cannot be a parameter of a client method`,
            );
            continue;
          }
          if (isMap(param.type)) {
            this.error("TSB007", param, `Map is not allowed in client method '${decl.name}.${method.name}'`);
            continue;
          }
          this.validateTypeRef(param.type, param, `client method '${decl.name}.${method.name}'`);
        }
        if (isMap(method.returnType)) {
          this.error("TSB007", method, "a client method cannot return a Map");
        } else if (method.returnType.name !== "void") {
          if (this.isClientType(method.returnType)) {
            this.error(
              "TSB019",
              method,
              `client type '${method.returnType.name}' cannot be returned by a client method`,
            );
          } else {
            this.validateTypeRef(
              method.returnType,
              method,
              `the return type of '${decl.name}.${method.name}'`,
            );
          }
        }
      }
    }
  }

  private validateContract(contract: ContractDecl): void {
    this.nameLength(contract.name, contract, "contract");
    if (
      this.structs.has(contract.name) ||
      this.events.has(contract.name) ||
      this.enums.has(contract.name) ||
      this.clients.has(contract.name)
    ) {
      this.error("TSB015", contract, `duplicate type '${contract.name}'`);
    }

    this.contractName = contract.name;

    // fields
    for (const field of contract.fields) {
      if (field.name.length > MAX_NAME) {
        this.error(
          "TSB005",
          field,
          `state field '${field.name}' is ${field.name.length} characters long; the limit is ${MAX_NAME}`,
        );
      }
      // State fields are only emitted as DataKey variants (PascalCase), so Rust keywords are fine;
      // what matters is that the variant is a valid identifier (checked below for collisions).
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(pascalCase(field.name)) || RUST_KEYWORDS.has(pascalCase(field.name))) {
        this.error(
          "TSB026",
          field,
          `state field '${field.name}' does not map to a valid DataKey variant`,
        );
      }
      if (field.name.startsWith("__")) {
        this.error(
          "TSB026",
          field,
          `state field '${field.name}' is reserved: names starting with '__' are generated by the compiler`,
        );
      }
      if (this.fields.has(field.name)) {
        this.error("TSB015", field, `duplicate state field '${field.name}'`);
        continue;
      }
      this.fields.set(field.name, field);
    }
    const variants = new Map<string, string>();
    for (const field of contract.fields) {
      if (!this.fields.has(field.name)) continue;
      const variant = pascalCase(field.name);
      const previous = variants.get(variant);
      if (previous !== undefined && previous !== field.name) {
        this.error(
          "TSB015",
          field,
          `state fields '${previous}' and '${field.name}' both compile to DataKey::${variant}`,
        );
      } else {
        variants.set(variant, field.name);
      }
    }
    for (const field of contract.fields) {
      if (isMap(field.type)) {
        if (field.durability !== "persistent") {
          this.error(
            "TSB007",
            field,
            `Map '${field.name}' must be @persistent (found @${field.durability})`,
          );
          continue;
        }
        if (field.type.args.length !== 2) {
          this.error("TSB007", field, `Map '${field.name}' needs two type arguments`);
          continue;
        }
        const key = field.type.args[0] as TypeRef;
        const value = field.type.args[1] as TypeRef;
        if (!this.isMapKey(key)) {
          this.error(
            "TSB007",
            field,
            `Map key in '${field.name}' must be a scalar type or a struct whose fields are all scalar`,
          );
          continue;
        }
        const keyStruct = this.structs.get(key.name);
        if (keyStruct) {
          const bytes = structKeyBytes(pascalCase(field.name), keyStruct.fields);
          if (bytes > MAX_LEDGER_KEY_BYTES) {
            this.error(
              "TSB007",
              field,
              `Map key '${key.name}' in '${field.name}' needs at least ${bytes} bytes and the network rejects ledger keys over ${MAX_LEDGER_KEY_BYTES}: use fewer fields or shorter names`,
            );
            continue;
          }
        }
        if (value.name === "Result" || value.name === "InvokeError") {
          this.error("TSB023", field, `${describe(value)} cannot be stored in '${field.name}'`);
          continue;
        }
        if (isMap(value) || !this.isValueType(value) || value.name === "void") {
          this.error("TSB007", field, `invalid Map value type in '${field.name}'`);
          continue;
        }
        if (isVec(value)) {
          this.validateTypeRef(value, field, `Map value in '${field.name}'`);
        }
        continue;
      }
      if (field.type.name === "void") {
        this.error("TSB002", field, `state field '${field.name}' cannot be void`);
        continue;
      }
      this.validateTypeRef(field.type, field, `state field '${field.name}'`);
    }

    // methods
    let constructors = 0;
    for (const method of contract.methods) {
      this.nameLength(method.name, method, "method");
      if (method.isConstructor) {
        constructors += 1;
        if (constructors > 1) {
          this.error("TSB015", method, "only one @constructor is allowed");
        }
      }
      const key = method.isConstructor ? "@constructor" : method.name;
      if (!method.isConstructor && method.name === "new") {
        this.error("TSB026", method, `method 'new' conflicts with the generated client constructor`);
      }
      if (this.methods.has(key)) {
        this.error("TSB015", method, `duplicate method '${method.name}'`);
        continue;
      }
      this.methods.set(key, method);
    }
    // The SDK client exposes try_<method> for every method: a method named try_<m> collides with it.
    for (const method of contract.methods) {
      if (method.isConstructor || !method.name.startsWith("try_")) continue;
      const base = method.name.slice(4);
      if (this.methods.has(base)) {
        this.error(
          "TSB026",
          method,
          `method '${method.name}' conflicts with the generated fallible client method for '${base}'`,
        );
      }
    }

    for (const method of contract.methods) {
      this.validateMethod(method);
    }
    this.checkOpenVouchers();
  }

  /** True when the last statement of the block always leaves the function. */
  private alwaysReturns(stmts: Stmt[]): boolean {
    const last = stmts[stmts.length - 1];
    if (!last) return false;
    if (last.kind === "return" || last.kind === "throw") return true;
    if (last.kind === "if" && last.else) {
      return this.alwaysReturns(last.then) && this.alwaysReturns(last.else);
    }
    if (last.kind === "switch") {
      if (last.defaultBody === undefined && last.exhaustive !== true) return false;
      if (!last.cases.every((item) => this.alwaysReturns(item.body))) return false;
      if (last.defaultBody && !this.alwaysReturns(last.defaultBody)) return false;
      return true;
    }
    return false;
  }

  private validateMethod(method: MethodDecl): void {
    if (isMap(method.returnType)) {
      this.error("TSB007", method, "a method cannot return a Map");
    } else if (method.returnType.name !== "void") {
      this.validateTypeRef(method.returnType, method, `the return type of '${method.name}'`);
    }

    const seenParams = new Set<string>();
    for (const param of method.params) {
      this.valueName(param.name, param, "parameter");
      if (seenParams.has(param.name)) {
        this.error("TSB015", param, `duplicate parameter '${param.name}'`);
      }
      seenParams.add(param.name);
      if (isMap(param.type)) {
        this.error("TSB007", param, "Map is only allowed on @persistent state fields");
        continue;
      }
      if (param.type.name === "void") {
        this.error("TSB002", param, `parameter '${param.name}' cannot be void`);
        continue;
      }
      if (param.type.name === MUXED_ADDRESS && !method.isConstructor) continue;
      this.validateTypeRef(param.type, param, `parameter '${param.name}'`);
    }

    const locals = new Map<string, Local>();
    const usedRustNames = new Set<string>();
    const state: FnState = {
      method,
      inConstructor: method.isConstructor,
      locals,
      usedRustNames,
      hasThrow: false,
      hasRequireAuth: false,
      hasTopLevelRequireAuth: false,
      writesState: false,
      hasExternal: false,
      movesOwnFunds: false,
      contractAddressLocals: new Set<string>(),
      hasAddressParam: method.params.some(
        (param) => param.type.name === "Address" || param.type.name === MUXED_ADDRESS,
      ),
      branchDepth: 0,
      loopDepth: 0,
      switchCaseDepth: 0,
    };
    for (const param of method.params) {
      const rustName = this.allocateRustName(state, param.name);
      locals.set(param.name, { type: param.type, isConst: false, isParam: true, rustName });
    }

    this.validateStmts(method.body, state);

    if (method.returnType.name !== "void" && !this.alwaysReturns(method.body)) {
      this.error(
        "TSB003",
        method,
        `'${method.name}' returns ${describe(method.returnType)} but does not end every path with return or throw`,
      );
    }

    let flowFlags: FlowFlags | undefined;
    if (method.isView === true || method.isConstructor) {
      if (method.isView === true) {
        const forbidden = state.writesState
          ? "tokenTransfer"
          : this.viewForbiddenEffect(method, this.flowContext(method));
        if (state.writesState || forbidden === "tokenTransfer") {
          this.error(
            "TSB028",
            method,
            `@view method '${method.name}' must not write state or call tokenTransfer`,
          );
        } else if (forbidden) {
          this.error(
            "TSB028",
            method,
            `@view method '${method.name}' calls @client method '${forbidden.client}.${forbidden.method}' which is not marked @view`,
          );
        }
      }
    } else {
      const flowCtx = this.flowContext(method);
      const flow = analyzeMethodFlow(method, flowCtx);
      flowFlags = flow;
      if (flow.effectViolation) {
        const ownMessage = `'${method.name}' moves the contract's own funds (tokenTransfer or a @client call) but never calls requireAuth() on every path`;
        if (method.isPublic === true) {
          if (flow.ownFundsViolation) this.warn("TSB100", method, ownMessage);
        } else if (flow.ownFundsViolation) {
          this.warn("TSB100", method, ownMessage);
        } else if (!state.hasRequireAuth) {
          if (state.writesState) {
            this.warn(
              "TSB100",
              method,
              `'${method.name}' writes state but never calls requireAuth()`,
            );
          } else {
            this.warn(
              "TSB100",
              method,
              `'${method.name}' calls another contract but never calls requireAuth()`,
            );
          }
        } else if (flow.reasons.has("before-auth")) {
          this.warn(
            "TSB100",
            method,
            `'${method.name}' runs an effect before requireAuth() on some path`,
          );
        } else {
          this.warn(
            "TSB100",
            method,
            `'${method.name}' only calls requireAuth() inside a branch or after an early return; some path runs an effect without it`,
          );
        }
      }
      this.flows.push({ method, flow });
      const finding = authParamFinding(method, this.fields, flowCtx);
      const allows = (code: string): boolean => method.allowedWarnings?.includes(code) === true;
      if (flow.payoutViolation && allows("TSB103")) this.noteAllowedWarning(method, "TSB103");
      if (flow.payoutViolation && !allows("TSB103")) {
        // Moving the contract's own funds after authorizing a caller-chosen address: like the TSB100
        // own-funds case, @public does not silence it and the mainnet/MCP gate blocks it.
        this.warn(
          "TSB103",
          method,
          `'${method.name}' sends the contract's own funds to an address chosen by the caller: it authorizes ${flow.payoutParam ? `parameter '${flow.payoutParam}'` : "an address"} without checking it against state on every path (for a withdrawal, check and debit the balance stored for it, e.g. const b = this.bal.get(${flow.payoutParam ?? "who"}) ?? 0n; if (b < x) throw ...; this.bal.set(${flow.payoutParam ?? "who"}, b - x); otherwise authorize a stored owner/admin address directly, or compare with it: if (${flow.payoutParam ?? "who"} != this.owner) throw ...)`,
        );
      } else if (finding && !finding.funds && method.isPublic !== true) {
        if (allows("TSB101")) this.noteAllowedWarning(method, "TSB101");
        else {
          this.warn(
            "TSB101",
            method,
            `'${method.name}' writes global state after authorizing parameter '${finding.param}'; anyone can pass their own address (compare it with state or mark the method @public)`,
          );
        }
      }
    }
    if (!method.isConstructor && flowFlags !== undefined) {
      method.authRequired = state.hasRequireAuth && !flowFlags.unauthorizedExit;
    }
  }

  private readonly flows: { method: MethodDecl; flow: FlowFlags }[] = [];

  /**
   * A payout can trust `this.owner` only if nobody can overwrite it. Advisory (TSB101), also on
   * @public methods: `@public setOwner(o) { o.requireAuth(); this.owner = o; }` hands the funds over.
   */
  private checkOpenVouchers(): void {
    // The message names the method that actually pays; a method that only compares against the
    // field is a weaker witness and is used only when no stronger one exists.
    const vouchers = new Map<string, { method: string; strong: boolean }>();
    const offer = (name: string, method: string, strong: boolean): void => {
      const existing = vouchers.get(name);
      if (!existing || (!existing.strong && strong)) vouchers.set(name, { method, strong });
    };
    for (const { method, flow } of this.flows) {
      if (!flow.ownTransfer) continue;
      const collect = (expr: Expr | undefined, strong: boolean): void => {
        if (!expr) return;
        walkExpr(expr, {
          onExpr: (node) => {
            if (node.kind !== "prop" || node.object.kind !== "this") return;
            const field = this.fields.get(node.name);
            if (field && !isMap(field.type)) offer(node.name, method.name, strong);
          },
        });
      };
      walkStatements(method.body, {
        onStmt: (stmt) => {
          if (stmt.kind === "var") collect(stmt.init, false);
        },
        onExpr: (expr) => {
          if (expr.kind === "call" && expr.callee.kind === "prop" && expr.callee.name === "requireAuth") collect(expr.callee.object, true);
          if (expr.kind === "call") for (const arg of expr.args) collect(arg, true);
          if (expr.kind === "binary" && ["==", "===", "!=", "!=="].includes(expr.op)) {
            collect(expr.left, false);
            collect(expr.right, false);
          }
        },
      });
    }
    // `this.owner = this.pending`: whoever can write `pending` ends up as the owner.
    for (let changed = true; changed; ) {
      changed = false;
      for (const { method } of this.flows) {
        const sources = new Map<string, Set<string>>();
        const fieldsIn = (expr: Expr): Set<string> => {
          const found = new Set<string>();
          walkExpr(expr, {
            onExpr: (node) => {
              if (node.kind === "prop" && node.object.kind === "this") found.add(node.name);
              if (node.kind === "ident") for (const name of sources.get(node.rustName ?? node.name) ?? []) found.add(name);
            },
          });
          return found;
        };
        walkStatements(method.body, {
          onStmt: (stmt) => {
            if (stmt.kind === "var" && stmt.init) sources.set(stmt.rustName ?? stmt.name, fieldsIn(stmt.init));
            if (stmt.kind !== "assign" || stmt.target.kind !== "state") return;
            const payout = vouchers.get(stmt.target.name);
            if (payout === undefined) return;
            for (const name of fieldsIn(stmt.value)) {
              const field = this.fields.get(name);
              if (!field || isMap(field.type)) continue;
              const previous = vouchers.get(name);
              offer(name, payout.method, payout.strong);
              if (vouchers.get(name) !== previous) changed = true;
            }
          },
        });
      }
    }
    for (const { method, flow } of this.flows) {
      const ctx = this.flowContext(method);
      const open = [...flow.openWrites].find((name) => {
        const field = this.fields.get(name);
        return vouchers.has(name) && field !== undefined && ctx.typeMayCarryAddress(field.type);
      });
      if (open === undefined) continue;
      if (method.allowedWarnings?.includes("TSB101")) {
        this.noteAllowedWarning(method, "TSB101");
        continue;
      }
      // The open-voucher message explains the risk better; drop the generic auth advisory for
      // the same method so a `setOwner` without @public does not get two TSB101 warnings.
      const generic = `'${method.name}' writes global state after authorizing parameter`;
      const index = this.diagnostics.findIndex((d) => d.code === "TSB101" && d.message.startsWith(generic));
      if (index >= 0) this.diagnostics.splice(index, 1);
      this.warn(
        "TSB101",
        method,
        `'${method.name}' lets any caller overwrite 'this.${open}', and '${vouchers.get(open)?.method ?? ""}' pays the contract's own funds trusting it (authorize the stored address first, or put // @allow TSB101: reason above the method)`,
      );
    }
    for (const { method } of this.flows) {
      for (const code of method.allowedWarnings ?? []) {
        if (this.allowedWarningUsed.has(`${method.name}:${code}`)) continue;
        this.warn(
          "TSB102",
          method,
          `// @allow ${code} above '${method.name}' is not needed: this method has no ${code} warning; remove it`,
        );
      }
    }
  }

  private readonly allowedWarningUsed = new Set<string>();

  private noteAllowedWarning(method: MethodDecl, code: string): void {
    this.allowedWarningUsed.add(`${method.name}:${code}`);
  }

  private flowContext(method: MethodDecl): FlowContext {
    const handles = new Map<string, string>();
    const knownTypes = new Map<string, string>();
    for (const param of method.params) knownTypes.set(param.name, param.type.name);
    walkStatements(method.body, {
      onStmt: (stmt) => {
        if (stmt.kind === "var") {
          knownTypes.set(stmt.rustName ?? stmt.name, stmt.type.name);
          if (this.clients.has(stmt.type.name)) {
            handles.set(stmt.rustName ?? stmt.name, stmt.type.name);
          }
        } else if (stmt.kind === "forOf" && stmt.elementType) {
          knownTypes.set(stmt.rustName ?? stmt.name, stmt.elementType.name);
        } else if (stmt.kind === "switch") {
          for (const item of stmt.cases) {
            if (!item.bindingTypes) continue;
            const names = item.bindingNames ?? item.bindings;
            item.bindingTypes.forEach((bindingType, index) => {
              const name = names[index];
              if (name && name !== "_") knownTypes.set(name, bindingType.name);
            });
          }
        }
      },
    });
    const typeMayCarryAddress = (type: TypeRef): boolean =>
      type.name === "Address" ||
      type.name === MUXED_ADDRESS ||
      isVec(type) ||
      this.structs.has(type.name) ||
      this.enums.has(type.name);
    const isAddressTyped = (expr: Expr): boolean => {
      if (expr.kind === "ident") {
        const type = knownTypes.get(expr.rustName ?? expr.name);
        return type === undefined ? true : typeMayCarryAddress({ name: type, args: [] });
      }
      if (expr.kind === "prop") {
        if (expr.enumOf) return false;
        if (expr.object.kind === "this") {
          const field = this.fields.get(expr.name);
          return field ? typeMayCarryAddress(field.type) : true;
        }
        return true;
      }
      if (expr.kind === "nullish") {
        return isAddressTyped(expr.left) || isAddressTyped(expr.right);
      }
      if (expr.kind === "call") return true;
      return false;
    };
    return {
      clientHandles: handles,
      clientMethodIsView: (clientName, methodName) => {
        const client = this.clients.get(clientName);
        const method = client?.methods.find((candidate) => candidate.name === methodName);
        return method?.isView === true;
      },
      isStateWrite: (fieldName, methodName) => {
        const field = this.fields.get(fieldName);
        if (!field) return false;
        if (isMap(field.type)) return methodName === "set";
        if (isVec(field.type)) return methodName === "set" || methodName === "push";
        return false;
      },
      isAddressTyped,
      typeMayCarryAddress,
      isMapField: (fieldName) => {
        const field = this.fields.get(fieldName);
        return field !== undefined && isMap(field.type);
      },
      isNumericMapField: (fieldName) => {
        const field = this.fields.get(fieldName);
        return field !== undefined && isMap(field.type) && ["u32", "i32", "u64", "i64", "u128", "i128"].includes(field.type.args[1]?.name ?? "");
      },
      amountFieldsOf: (fieldName) => {
        const field = this.fields.get(fieldName);
        const struct = field && isMap(field.type) ? this.structs.get(field.type.args[1]?.name ?? "") : undefined;
        return (struct?.fields ?? []).filter((item) => item.type.name === "i128" || item.type.name === "u128").map((item) => item.name);
      },
    };
  }

  /** First forbidden effect of a @view method: tokenTransfer or a non-@view client call. */
  private viewForbiddenEffect(
    method: MethodDecl,
    ctx: FlowContext,
  ): "tokenTransfer" | { client: string; method: string } | undefined {
    let finding: "tokenTransfer" | { client: string; method: string } | undefined;
    walkStatements(method.body, {
      onExpr: (expr) => {
        if (finding || expr.kind !== "call") return;
        const callee = expr.callee;
        if (callee.kind === "ident") {
          if (callee.name === "tokenTransfer") finding = "tokenTransfer";
          return;
        }
        if (callee.kind !== "prop" || callee.object.kind !== "ident") return;
        const handle = callee.object.rustName ?? callee.object.name;
        const clientName = ctx.clientHandles.get(handle);
        if (!clientName) return;
        if (!ctx.clientMethodIsView(clientName, callee.name)) {
          finding = { client: clientName, method: callee.name };
        }
      },
    });
    return finding;
  }

  // ---------- statements ----------

  private validateStmts(stmts: Stmt[], state: FnState): void {
    for (const stmt of stmts) {
      this.validateStmt(stmt, state);
    }
  }

  private validateStmt(stmt: Stmt, state: FnState): void {
    switch (stmt.kind) {
      case "var":
        this.validateVar(stmt, state);
        return;
      case "assign":
        this.validateAssign(stmt, state);
        return;
      case "if": {
        const type = this.infer(stmt.test, undefined, state);
        if (type && type.name !== "bool") {
          this.error(
            "TSB003",
            stmt.test,
            `if condition must be bool, got ${describe(type)}`,
          );
        }
        state.branchDepth += 1;
        this.withScope(state, () => this.validateStmts(stmt.then, state));
        const alternate = stmt.else;
        if (alternate) this.withScope(state, () => this.validateStmts(alternate, state));
        state.branchDepth -= 1;
        return;
      }
      case "while": {
        const type = this.infer(stmt.test, undefined, state);
        if (type && type.name !== "bool") {
          this.error("TSB003", stmt.test, `while condition must be bool, got ${describe(type)}`);
        }
        state.loopDepth += 1;
        state.branchDepth += 1;
        this.withScope(state, () => this.validateStmts(stmt.body, state));
        state.branchDepth -= 1;
        state.loopDepth -= 1;
        return;
      }
      case "for": {
        this.withScope(state, () => {
          if (stmt.init) this.validateStmt(stmt.init, state);
          const type = this.infer(stmt.test, undefined, state);
          if (type && type.name !== "bool") {
            this.error("TSB003", stmt.test, `for condition must be bool, got ${describe(type)}`);
          }
          if (stmt.update) this.validateStmt(stmt.update, state);
          state.loopDepth += 1;
          state.branchDepth += 1;
          this.validateStmts(stmt.body, state);
          state.branchDepth -= 1;
          state.loopDepth -= 1;
        });
        return;
      }
      case "forOf": {
        const iterableType = this.infer(stmt.iterable, undefined, state);
        if (!iterableType) return;
        if (!isVec(iterableType)) {
          this.error(
            "TSB003",
            stmt.iterable,
            `for...of iterates a Vec value, got ${describe(iterableType)}`,
          );
          return;
        }
        this.valueName(stmt.name, stmt, "binding");
        if (state.locals.has(stmt.name)) {
          this.error("TSB015", stmt, `binding '${stmt.name}' reuses an existing name`);
          return;
        }
        const element = iterableType.args[0] as TypeRef;
        stmt.elementType = element;
        const rustName = this.allocateRustName(state, stmt.name);
        stmt.rustName = rustName;
        this.withScope(state, () => {
          state.locals.set(stmt.name, { type: element, isConst: stmt.isConst, rustName });
          state.loopDepth += 1;
          state.branchDepth += 1;
          this.validateStmts(stmt.body, state);
          state.branchDepth -= 1;
          state.loopDepth -= 1;
        });
        return;
      }
      case "break":
      case "continue": {
        if (state.loopDepth === 0) {
          if (state.switchCaseDepth > 0) {
            this.error(
              "TSB020",
              stmt,
              stmt.kind === "break"
                ? "switch cases do not fall through; remove 'break'"
                : `'${stmt.kind}' can only be used inside a for or while loop`,
            );
          } else {
            this.error("TSB020", stmt, `'${stmt.kind}' can only be used inside a for or while loop`);
          }
        }
        return;
      }
      case "switch": {
        this.validateSwitch(stmt, state);
        return;
      }
      case "return": {
        const expected = state.method.returnType;
        if (!stmt.value) {
          if (expected.name !== "void") {
            this.error(
              "TSB003",
              stmt,
              `'${state.method.name}' must return a value of type ${describe(expected)}`,
            );
          }
          return;
        }
        if (expected.name === "void") {
          this.error("TSB003", stmt, `'${state.method.name}' is void and cannot return a value`);
          return;
        }
        const actual = this.infer(stmt.value, expected, state);
        this.expectType(actual, expected, stmt, "TSB003", "return value");
        return;
      }
      case "throw": {
        if (state.inConstructor) {
          this.error("TSB013", stmt, "a @constructor cannot throw");
          return;
        }
        if (!this.hasErrorEnum) {
          this.error("TSB006", stmt, "throw needs an @error enum");
          return;
        }
        if (!this.errorVariants.has(stmt.variant)) {
          this.error(
            "TSB006",
            stmt,
            `unknown error variant '${stmt.variant}'; declared: ${[...this.errorVariants].join(", ") || "(none)"}`,
          );
          return;
        }
        state.hasThrow = true;
        return;
      }
      case "expr": {
        const type = this.infer(stmt.expr, undefined, state);
        if (type && this.isClientType(type)) {
          this.error("TSB019", stmt.expr, "client handle cannot be used as a value; call one of its methods");
        }
        return;
      }
    }
  }

  private validateSwitch(stmt: Extract<Stmt, { kind: "switch" }>, state: FnState): void {
    const selectorType = this.infer(stmt.selector, undefined, state);
    if (!selectorType) return;
    type SwitchVariant = { name: string; payload: TypeRef[] };
    let selectorName: string;
    let variants: SwitchVariant[];
    if (selectorType.name === "Result") {
      const inner = selectorType.args[0] ?? { name: "void", args: [] };
      selectorName = "Result";
      variants = [
        { name: "Ok", payload: inner.name === "void" ? [] : [inner] },
        { name: "Err", payload: [{ name: "InvokeError", args: [] }] },
      ];
    } else if (selectorType.name === "InvokeError") {
      selectorName = "InvokeError";
      variants = [
        { name: "Contract", payload: [{ name: "u32", args: [] }] },
        { name: "Abort", payload: [] },
      ];
    } else {
      const enumDecl = this.enums.get(selectorType.name);
      if (!enumDecl) {
        this.error(
          "TSB022",
          stmt,
          `switch only works on an enum, @union, Result or InvokeError value, got ${describe(selectorType)}`,
        );
        return;
      }
      selectorName = enumDecl.name;
      variants = enumDecl.variants.map((variant) => ({
        name: variant.name,
        payload: variant.payload.map((field) => field.type),
      }));
    }
    stmt.enumName = selectorName;

    const savedLoopDepth = state.loopDepth;
    const validateBody = (
      body: Stmt[],
      bindings: { name: string; type: TypeRef }[],
      at: Position,
      caseItem?: SwitchCase,
    ): void => {
      const names = new Set<string>();
      for (const binding of bindings) {
        if (binding.name === "_") continue;
        this.valueName(binding.name, at, "binding");
        if (names.has(binding.name)) {
          this.error("TSB015", at, `duplicate binding '${binding.name}'`);
        }
        names.add(binding.name);
        if (state.locals.has(binding.name)) {
          this.error("TSB015", at, `binding '${binding.name}' reuses an existing name`);
        }
      }
      this.withScope(state, () => {
        const bindingNames: string[] = [];
        for (const binding of bindings) {
          if (binding.name === "_") {
            bindingNames.push("_");
            continue;
          }
          const rustName = this.allocateRustName(state, binding.name);
          bindingNames.push(rustName);
          state.locals.set(binding.name, { type: binding.type, isConst: false, rustName });
        }
        if (caseItem && bindingNames.length === caseItem.bindings.length) {
          caseItem.bindingNames = bindingNames;
        }
        state.loopDepth = 0;
        state.switchCaseDepth += 1;
        state.branchDepth += 1;
        this.validateStmts(body, state);
        state.branchDepth -= 1;
        state.switchCaseDepth -= 1;
        state.loopDepth = savedLoopDepth;
      });
    };

    const seenVariants = new Set<string>();
    for (const item of stmt.cases) {
      if (item.caseEnum !== selectorName) {
        this.error(
          "TSB003",
          item,
          `case '${item.caseEnum}.${item.variant}' does not match the selector type '${selectorName}'`,
        );
        continue;
      }
      const variant = variants.find((candidate) => candidate.name === item.variant);
      if (!variant) {
        this.error("TSB002", item, `'${selectorName}' has no variant '${item.variant}'`);
        continue;
      }
      if (seenVariants.has(variant.name)) {
        this.error("TSB015", item, `duplicate case for variant '${variant.name}'`);
      }
      seenVariants.add(variant.name);
      if (variant.payload.length === 0 && item.bindings.length > 0) {
        this.error(
          "TSB022",
          item,
          `variant '${variant.name}' has no payload; write 'case ${selectorName}.${variant.name}:'`,
        );
      } else if (variant.payload.length > 0 && item.bindings.length !== variant.payload.length) {
        this.error(
          "TSB022",
          item,
          `variant '${variant.name}' carries ${variant.payload.length} value(s); bind them like 'case ${selectorName}.${variant.name}(...)'`,
        );
      }
      const bindings =
        variant.payload.length === item.bindings.length
          ? variant.payload.map((fieldType, index) => ({
              name: item.bindings[index] as string,
              type: fieldType,
            }))
          : [];
      item.bindingTypes = bindings.map((binding) => binding.type);
      validateBody(item.body, bindings, item, item);
    }

    if (stmt.defaultBody) {
      validateBody(stmt.defaultBody, [], stmt);
    } else {
      const missing = variants
        .filter((variant) => !seenVariants.has(variant.name))
        .map((variant) => variant.name);
      if (missing.length > 0) {
        this.error(
          "TSB022",
          stmt,
          `switch is not exhaustive: add a default clause or the case(s) ${missing.join(", ")}`,
        );
      } else {
        stmt.exhaustive = true;
      }
    }
  }

  private isContractAddressValue(expr: Expr, state: FnState): boolean {
    if (expr.kind === "call" && expr.callee.kind === "ident" && expr.callee.name === "contractAddress") {
      return true;
    }
    return expr.kind === "ident" && state.contractAddressLocals.has(expr.name);
  }

  private validateVar(stmt: VarDecl, state: FnState): void {
    this.valueName(stmt.name, stmt, "variable");
    if (state.locals.has(stmt.name)) {
      this.error("TSB015", stmt, `duplicate variable '${stmt.name}'`);
      return;
    }
    const rustName = this.allocateRustName(state, stmt.name);
    stmt.rustName = rustName;
    if (this.isClientType(stmt.type)) {
      this.validateClientHandle(stmt, state);
      return;
    }
    if (this.isContractAddressValue(stmt.init, state)) state.contractAddressLocals.add(stmt.name);
    else state.contractAddressLocals.delete(stmt.name);
    if (stmt.type.name === "Result") {
      this.validateResultType(stmt.type, stmt);
      const init = stmt.init;
      const isTryCall =
        init.kind === "call" && init.callee.kind === "ident" && init.callee.name === "tryCall";
      if (!isTryCall) {
        this.infer(stmt.init, undefined, state);
        this.error(
          "TSB023",
          stmt,
          `Result<T> variables must be initialized with tryCall(handle.method(...))`,
        );
      } else {
        const actual = this.infer(stmt.init, stmt.type, state);
        this.expectType(actual, stmt.type, stmt, "TSB003", `initializer of '${stmt.name}'`);
      }
      state.locals.set(stmt.name, { type: stmt.type, isConst: stmt.isConst, rustName });
      return;
    }
    if (stmt.type.name === "InvokeError") {
      this.error("TSB023", stmt, "InvokeError values only come from 'case Result.Err(err)'");
      state.locals.set(stmt.name, { type: stmt.type, isConst: stmt.isConst, rustName });
      return;
    }
    if (isMap(stmt.type)) {
      this.error("TSB007", stmt, "a local variable cannot be a Map");
      return;
    }
    if (stmt.type.name === "void") {
      this.error("TSB002", stmt, `variable '${stmt.name}' cannot be void`);
      return;
    }
    this.validateTypeRef(stmt.type, stmt, `variable '${stmt.name}'`);
    const actual = this.infer(stmt.init, stmt.type, state);
    this.expectType(actual, stmt.type, stmt, "TSB003", `initializer of '${stmt.name}'`);
    state.locals.set(stmt.name, { type: stmt.type, isConst: stmt.isConst, rustName });
  }

  private validateResultType(type: TypeRef, at: Position): void {
    if (type.args.length !== 1) {
      this.error("TSB023", at, "Result needs exactly one type argument: Result<T> or Result<void>");
      return;
    }
    const inner = type.args[0] as TypeRef;
    if (inner.name === "Result" || inner.name === "InvokeError") {
      this.error("TSB023", at, `Result cannot hold ${describe(inner)}`);
      return;
    }
    if (inner.name === "void") return;
    if (isMap(inner)) {
      this.error("TSB023", at, "Result cannot hold a Map");
      return;
    }
    this.validateTypeRef(inner, at, "Result");
  }

  private validateClientHandle(stmt: VarDecl, state: FnState): void {
    const register = (): void => {
      state.locals.set(stmt.name, {
        type: stmt.type,
        isConst: stmt.isConst,
        rustName: stmt.rustName as string,
      });
    };
    const init = stmt.init;
    if (init.kind !== "call" || init.callee.kind !== "ident" || init.callee.name !== "clientAt") {
      this.error(
        "TSB019",
        stmt,
        `client handle '${stmt.name}' must be created with clientAt(${stmt.type.name}, address)`,
      );
      register();
      return;
    }
    if (init.args.length !== 2) {
      this.error("TSB019", init, "clientAt takes (ClientName, address)");
      register();
      return;
    }
    const first = init.args[0] as Expr;
    if (first.kind !== "ident" || first.name !== stmt.type.name) {
      this.error("TSB019", first, `clientAt must name the declared client '${stmt.type.name}'`);
    }
    const addressArg = init.args[1] as Expr;
    const address = { name: "Address", args: [] };
    const actual = this.infer(addressArg, address, state);
    this.expectType(actual, address, addressArg, "TSB003", `address of client handle '${stmt.name}'`);
    register();
  }

  private validateAssign(
    stmt: Extract<Stmt, { kind: "assign" }>,
    state: FnState,
  ): void {
    if (stmt.target.kind === "state") {
      const field = this.fields.get(stmt.target.name);
      if (!field) {
        this.error("TSB002", stmt, `unknown state field '${stmt.target.name}'`);
        return;
      }
      if (isMap(field.type)) {
        this.error(
          "TSB009",
          stmt,
          `Map field '${field.name}' is written with .set(key, value), not assigned directly`,
        );
        return;
      }
      const actual = this.infer(stmt.value, field.type, state);
      this.expectType(actual, field.type, stmt, "TSB003", `assignment to '${field.name}'`);
      state.writesState = true;
      return;
    }
    const local = state.locals.get(stmt.target.name);
    if (!local) {
      this.error("TSB002", stmt, `unknown variable '${stmt.target.name}'`);
      return;
    }
    stmt.target.rustName = local.rustName;
    if (this.isClientType(local.type)) {
      this.error("TSB019", stmt, `client handle '${stmt.target.name}' cannot be reassigned`);
      return;
    }
    if (local.isParam) {
      this.error("TSB001", stmt, `cannot assign to parameter '${stmt.target.name}'; use a local variable`);
      return;
    }
    if (local.isConst) {
      this.error("TSB001", stmt, `cannot assign to const variable '${stmt.target.name}'`);
      return;
    }
    const actual = this.infer(stmt.value, local.type, state);
    this.expectType(actual, local.type, stmt, "TSB003", `assignment to '${stmt.target.name}'`);
    state.locals.set(stmt.target.name, {
      type: local.type,
      isConst: false,
      rustName: local.rustName,
    });
    if (this.isContractAddressValue(stmt.value, state)) {
      state.contractAddressLocals.add(stmt.target.name);
    } else {
      state.contractAddressLocals.delete(stmt.target.name);
    }
  }

  // ---------- expressions ----------

  private expectType(
    actual: TypeRef | undefined,
    expected: TypeRef,
    at: Position,
    code: string,
    what: string,
  ): void {
    if (!actual) return;
    if (isOption(actual)) {
      this.error(
        "TSB011",
        at,
        `${what}: this value is optional (Map.get, Vec.get and MuxedAddress.id can miss); unwrap it with '?? <default>'`,
      );
      return;
    }
    if (!sameType(actual, expected)) {
      this.error(
        code,
        at,
        `${what}: expected ${describe(expected)}, got ${describe(actual)}${actual.name === MUXED_ADDRESS && expected.name === "Address" ? " (use .address())" : ""}`,
      );
    }
  }

  private infer(expr: Expr, expected: TypeRef | undefined, state: FnState): TypeRef | undefined {
    switch (expr.kind) {
      case "number": {
        const inferred = this.inferNumber(expr, expected);
        if (inferred) expr.rustType = inferred.name;
        return inferred;
      }
      case "bool": {
        if (expected && expected.name !== "bool") {
          this.error("TSB003", expr, `expected ${describe(expected)}, got bool`);
          return undefined;
        }
        return { name: "bool", args: [] };
      }
      case "string": {
        if (expected && expected.name === "Symbol") {
          if (!SYMBOL_LITERAL.test(expr.value)) {
            this.error(
              "TSB027",
              expr,
              `invalid Symbol literal '${expr.value}': use 1-32 characters from a-z, A-Z, 0-9 and _`,
            );
            return undefined;
          }
          expr.asSymbol = true;
          return { name: "Symbol", args: [] };
        }
        if (expected && expected.name !== "string") {
          this.error("TSB003", expr, `expected ${describe(expected)}, got a string literal`);
          return undefined;
        }
        return { name: "string", args: [] };
      }
      case "array": {
        if (!expected || !isVec(expected)) {
          this.error(
            "TSB009",
            expr,
            "array literals need a known Vec<T> type: annotate the variable, parameter or return type",
          );
          return undefined;
        }
        const element = expected.args[0] as TypeRef;
        expr.elements.forEach((item, index) => {
          const actual = this.infer(item, element, state);
          this.expectType(actual, element, item, "TSB003", `element ${index + 1} of ${describe(expected)}`);
        });
        return expected;
      }
      case "ident": {
        const local = state.locals.get(expr.name);
        if (local) {
          expr.rustName = local.rustName;
          return local.type;
        }
        this.error("TSB002", expr, `unknown identifier '${expr.name}'`);
        return undefined;
      }
      case "this":
        this.error("TSB009", expr, "use this.<field> to read or write state");
        return undefined;
      case "prop": {
        if (expr.object.kind !== "this") {
          return this.inferFieldAccess(expr, state);
        }
        const field = this.fields.get(expr.name);
        if (!field) {
          this.error("TSB002", expr, `unknown state field '${expr.name}'`);
          return undefined;
        }
        if (state.inConstructor) {
          this.error("TSB014", expr, `a @constructor cannot read state ('${expr.name}')`);
          return undefined;
        }
        if (isMap(field.type)) {
          this.error(
            "TSB009",
            expr,
            `Map field '${expr.name}' must be used with .get(key), .set(key, value) or .has(key)`,
          );
          return undefined;
        }
        return field.type;
      }
      case "call":
        return this.inferCall(expr, state);
      case "binary":
        return this.inferBinary(expr, state);
      case "unary": {
        if (expr.op === "!") {
          const operand = this.infer(expr.operand, { name: "bool", args: [] }, state);
          if (operand && operand.name !== "bool") {
            this.error("TSB003", expr, `'!' expects bool, got ${describe(operand)}`);
            return undefined;
          }
          return { name: "bool", args: [] };
        }
        if (expr.operand.kind === "number") {
          const inferred = this.inferNegativeNumber(expr.operand, expected, expr);
          if (inferred && expr.operand.kind === "number") expr.operand.rustType = inferred.name;
          return inferred;
        }
        const operand = this.infer(expr.operand, expected, state);
        if (!operand) return undefined;
        if (!isInteger(operand)) {
          this.error("TSB003", expr, `unary '-' expects an integer, got ${describe(operand)}`);
          return undefined;
        }
        if (operand.name === "u32" || operand.name === "u64") {
          this.error("TSB003", expr, `${operand.name} cannot be negative`);
          return undefined;
        }
        return operand;
      }
      case "nullish": {
        const left = this.infer(expr.left, undefined, state);
        if (!left) return undefined;
        if (!isOption(left)) {
          this.error(
            "TSB011",
            expr,
            "'??' can only be applied to an optional value: Map.get(...), Vec.get(...) or MuxedAddress.id()",
          );
          return undefined;
        }
        const inner = left.args[0] as TypeRef;
        const right = this.infer(expr.right, inner, state);
        if (right && isOption(right) && sameType(right.args[0] as TypeRef, inner)) {
          // Chained `a ?? b ?? c`: `a ?? b` where b is itself optional stays optional (`u32 | undefined`),
          // so the next `??` unwraps it, like TypeScript's nullish coalescing.
          return optionOf(inner);
        }
        if (right && !sameType(right, inner)) {
          this.error(
            "TSB003",
            expr,
            `'??' default: expected ${describe(inner)}, got ${describe(right)}`,
          );
          return undefined;
        }
        return inner;
      }
      case "object":
        return this.inferStructLiteral(expr, expected, state);
      case "errorRef":
        this.error("TSB006", expr, "unexpected error reference");
        return undefined;
    }
  }

  /** Reads a field from a struct value (anything other than `this.<stateField>`). */
  private inferFieldAccess(
    expr: Extract<Expr, { kind: "prop" }>,
    state: FnState,
  ): TypeRef | undefined {
    if (expr.object.kind === "ident" && !state.locals.has(expr.object.name)) {
      const enumDecl = this.enums.get(expr.object.name);
      if (enumDecl) {
        const variant = enumDecl.variants.find((candidate) => candidate.name === expr.name);
        if (!variant) {
          this.error("TSB002", expr, `enum '${enumDecl.name}' has no variant '${expr.name}'`);
          return undefined;
        }
        expr.enumOf = enumDecl.name;
        return { name: enumDecl.name, args: [] };
      }
    }
    const objectType = this.infer(expr.object, undefined, state);
    if (!objectType) return undefined;
    if (this.isClientType(objectType)) {
      this.error(
        "TSB019",
        expr,
        `client handle '${objectType.name}' cannot be read as a value; call one of its methods`,
      );
      return undefined;
    }
    if (isOption(objectType)) {
      this.error(
        "TSB011",
        expr,
        `this value is optional (Map.get, Vec.get and MuxedAddress.id can miss); unwrap it with '?? <default>' before reading '.${expr.name}'`,
      );
      return undefined;
    }
    const struct = this.structs.get(objectType.name);
    if (!struct) {
      this.error(
        "TSB009",
        expr,
        `'.${expr.name}' can only be read from a struct value, got ${describe(objectType)}`,
      );
      return undefined;
    }
    const field = struct.fields.find((candidate) => candidate.name === expr.name);
    if (!field) {
      this.error("TSB002", expr, `struct '${struct.name}' has no field '${expr.name}'`);
      return undefined;
    }
    expr.fieldType = field.type;
    return field.type;
  }

  private inferStructLiteral(
    expr: Extract<Expr, { kind: "object" }>,
    expected: TypeRef | undefined,
    state: FnState,
  ): TypeRef | undefined {
    if (!expected || !this.structs.has(expected.name)) {
      this.error(
        "TSB009",
        expr,
        "struct literals need a known struct type: annotate the variable, parameter or return type (object literals are also allowed in emit(...))",
      );
      return undefined;
    }
    const struct = this.structs.get(expected.name) as StructDecl;
    const byName = new Map(struct.fields.map((field) => [field.name, field]));
    const seen = new Set<string>();
    for (const prop of expr.props) {
      if (seen.has(prop.name)) {
        this.error("TSB017", prop.value, `struct '${struct.name}': duplicate field '${prop.name}'`);
        continue;
      }
      seen.add(prop.name);
      const field = byName.get(prop.name);
      if (!field) {
        this.error("TSB017", prop.value, `struct '${struct.name}' has no field '${prop.name}'`);
        continue;
      }
      const actual = this.infer(prop.value, field.type, state);
      if (actual && !sameType(actual, field.type)) {
        this.error(
          "TSB003",
          prop.value,
          `struct '${struct.name}': field '${prop.name}' expects ${describe(field.type)}, got ${describe(actual)}`,
        );
      }
    }
    const missing = struct.fields
      .filter((field) => !seen.has(field.name))
      .map((field) => field.name);
    if (missing.length > 0) {
      this.error(
        "TSB017",
        expr,
        `struct '${struct.name}' literal is missing field(s): ${missing.join(", ")}`,
      );
    }
    expr.structName = struct.name;
    return expected;
  }

  private inferNumber(
    expr: Extract<Expr, { kind: "number" }>,
    expected: TypeRef | undefined,
  ): TypeRef | undefined {
    const raw = expr.raw.replace(/_/g, "");
    if (raw.includes(".") || raw.includes("e") || raw.includes("E")) {
      this.error(
        "TSB003",
        expr,
        "decimal literals are not supported; the host has no floating point",
      );
      return undefined;
    }
    let value: bigint;
    try {
      value = BigInt(raw);
    } catch {
      this.error("TSB003", expr, `invalid integer literal '${expr.raw}'`);
      return undefined;
    }

    if (expected && !isInteger(expected)) {
      this.error("TSB003", expr, `expected ${describe(expected)}, got a number literal`);
      return undefined;
    }
    if (expected) {
      if (expr.isBigInt) {
        if (expected.name === "u32") {
          this.error("TSB003", expr, "use a plain integer literal for u32 (drop the 'n' suffix)");
          return undefined;
        }
        if (!this.fits(value, expected.name)) {
          this.error("TSB003", expr, `literal ${raw} does not fit in ${expected.name}`);
          return undefined;
        }
        return expected;
      }
      if (expected.name === "u32") {
        if (value > U32_MAX) {
          this.error("TSB003", expr, `literal ${raw} does not fit in u32`);
          return undefined;
        }
        return expected;
      }
      this.error(
        "TSB003",
        expr,
        `use a bigint literal (e.g. ${raw}n) for ${expected.name}; plain integer literals are u32`,
      );
      return undefined;
    }
    if (expr.isBigInt) {
      if (!this.fits(value, "i128")) {
        this.error("TSB003", expr, `literal ${raw} does not fit in i128`);
        return undefined;
      }
      return { name: "i128", args: [] };
    }
    if (value > U32_MAX) {
      this.error(
        "TSB003",
        expr,
        `literal ${raw} does not fit in u32; add an 'n' suffix for i128, u64 or i64`,
      );
      return undefined;
    }
    return { name: "u32", args: [] };
  }

  /** `value` is the magnitude of the literal; `negative` is true when a unary '-' applies. */
  private fits(value: bigint, type: string, negative = false): boolean {
    switch (type) {
      case "u32":
        return !negative && value >= 0n && value <= U32_MAX;
      case "u64":
        return !negative && value >= 0n && value <= U64_MAX;
      case "i64":
        return value <= (negative ? I64_ABS_MIN : I64_MAX);
      case "i128":
        return value <= (negative ? I128_ABS_MIN : I128_MAX);
      default:
        return false;
    }
  }

  /** Validates `-<number literal>` with the sign applied before the range check. */
  private inferNegativeNumber(
    operand: Extract<Expr, { kind: "number" }>,
    expected: TypeRef | undefined,
    at: Expr,
  ): TypeRef | undefined {
    const raw = operand.raw.replace(/_/g, "");
    if (raw.includes(".") || raw.includes("e") || raw.includes("E")) {
      this.error(
        "TSB003",
        at,
        "decimal literals are not supported; the host has no floating point",
      );
      return undefined;
    }
    let value: bigint;
    try {
      value = BigInt(raw);
    } catch {
      this.error("TSB003", at, `invalid integer literal '-${operand.raw}'`);
      return undefined;
    }
    if (expected) {
      if (!isInteger(expected)) {
        this.error("TSB003", at, `expected ${describe(expected)}, got a number literal`);
        return undefined;
      }
      if (expected.name === "u32" || expected.name === "u64") {
        this.error("TSB003", at, `${expected.name} cannot be negative`);
        return undefined;
      }
      if (!operand.isBigInt) {
        this.error(
          "TSB003",
          at,
          `use a bigint literal (e.g. -${raw}n) for ${expected.name}; plain integer literals are u32`,
        );
        return undefined;
      }
      if (!this.fits(value, expected.name, true)) {
        this.error("TSB003", at, `literal -${raw} does not fit in ${expected.name}`);
        return undefined;
      }
      return expected;
    }
    if (!operand.isBigInt) {
      this.error("TSB003", at, "u32 cannot be negative");
      return undefined;
    }
    if (!this.fits(value, "i128", true)) {
      this.error("TSB003", at, `literal -${raw} does not fit in i128`);
      return undefined;
    }
    return { name: "i128", args: [] };
  }

  private inferCall(expr: Extract<Expr, { kind: "call" }>, state: FnState): TypeRef | undefined {
    const callee = expr.callee;

    if (callee.kind === "ident") {
      switch (callee.name) {
        case "clientAt":
          this.error(
            "TSB019",
            expr,
            "clientAt(Client, address) can only initialize a local handle: const c: Token = clientAt(Token, address)",
          );
          return undefined;
        case "tryCall": {
          if (expr.args.length !== 1) {
            this.error("TSB021", expr, "tryCall takes exactly one client method call");
            return undefined;
          }
          const inner = expr.args[0] as Expr;
          if (
            inner.kind !== "call" ||
            inner.callee.kind !== "prop" ||
            inner.callee.object.kind !== "ident"
          ) {
            this.error("TSB021", inner, "tryCall expects a call like tryCall(token.transfer(from, to, amount))");
            return undefined;
          }
          const handle = inner.callee.object;
          const local = state.locals.get(handle.name);
          if (!local || !this.isClientType(local.type)) {
            this.error("TSB021", inner, "tryCall expects a call on a client handle created with clientAt(...)");
            return undefined;
          }
          handle.rustName = local.rustName;
          const result = this.inferClientCall(inner, inner.callee.name, local.type.name, state);
          if (!result) return undefined;
          return { name: "Result", args: [result] };
        }
        case "unwrapCall": {
          if (expr.args.length !== 2) {
            this.error("TSB024", expr, "unwrapCall takes (result, Error.Variant)");
            return undefined;
          }
          const resArg = expr.args[0] as Expr;
          const resType = this.infer(resArg, undefined, state);
          if (!resType) return undefined;
          if (resType.name !== "Result") {
            this.error(
              "TSB024",
              resArg,
              `unwrapCall expects a Result<T> value from tryCall, got ${describe(resType)}`,
            );
            return undefined;
          }
          const errArg = expr.args[1] as Expr;
          if (
            errArg.kind !== "prop" ||
            errArg.object.kind !== "ident" ||
            errArg.object.name !== "Error"
          ) {
            this.error(
              "TSB024",
              errArg,
              "unwrapCall's second argument must be an error variant like Error.Failed",
            );
            return undefined;
          }
          if (state.inConstructor) {
            this.error("TSB013", expr, "a @constructor cannot throw");
            return undefined;
          }
          if (!this.hasErrorEnum) {
            this.error("TSB006", expr, "unwrapCall needs an @error enum");
            return undefined;
          }
          if (!this.errorVariants.has(errArg.name)) {
            this.error(
              "TSB006",
              errArg,
              `unknown error variant '${errArg.name}'; declared: ${[...this.errorVariants].join(", ") || "(none)"}`,
            );
            return undefined;
          }
          state.hasThrow = true;
          expr.throwsError = true;
          const inner = resType.args[0] ?? { name: "void", args: [] };
          if (inner.name === "void") expr.unwrapVoid = true;
          return inner;
        }
        case "emit":
          return this.inferEmit(expr, state);
        case "tokenTransfer": {
          if (expr.args.length !== 4) {
            this.error("TSB009", expr, "tokenTransfer expects (token, from, to, amount)");
            return undefined;
          }
          state.hasExternal = true;
          const source = expr.args[1] as Expr;
          if (this.isContractAddressValue(source, state)) {
            state.movesOwnFunds = true;
          }
          const expected: TypeRef[] = [
            { name: "Address", args: [] },
            { name: "Address", args: [] },
            { name: "Address", args: [] },
            { name: "i128", args: [] },
          ];
          expr.args.forEach((arg, index) => {
            const want = expected[index] as TypeRef;
            const actual = this.infer(arg, want, state);
            this.expectType(actual, want, arg, "TSB003", `argument ${index + 1} of tokenTransfer`);
          });
          return { name: "void", args: [] };
        }
        case "contractAddress": {
          if (expr.args.length !== 0) {
            this.error("TSB009", expr, "contractAddress() takes no arguments");
            return undefined;
          }
          return { name: "Address", args: [] };
        }
        case "now": {
          if (expr.args.length !== 0) {
            this.error("TSB009", expr, "now() takes no arguments");
            return undefined;
          }
          return { name: "u64", args: [] };
        }
        case "ledgerSequence": {
          if (expr.args.length !== 0) {
            this.error("TSB009", expr, "ledgerSequence() takes no arguments");
            return undefined;
          }
          return { name: "u32", args: [] };
        }
        default:
          this.error("TSB002", expr, `unknown function '${callee.name}'`);
          return undefined;
      }
    }

    if (callee.kind === "prop") {
      // Cross-contract client calls: <handle>.<method>(...)
      if (callee.object.kind === "ident") {
        const local = state.locals.get(callee.object.name);
        if (local && this.isClientType(local.type)) {
          callee.object.rustName = local.rustName;
          return this.inferClientCall(expr, callee.name, local.type.name, state);
        }
      }
      // MuxedAddress parameters: to.address() and to.id()
      if (callee.object.kind === "ident" && state.locals.get(callee.object.name)?.type.name === MUXED_ADDRESS) {
        return this.inferMuxedCall(expr, callee, state);
      }
      // Vec methods: len, isEmpty, get, push, set
      const vecResult = this.tryInferVecCall(expr, callee, state);
      if (vecResult !== NOT_VEC) return vecResult;
      // Map field methods: this.<field>.get/set/has(...)
      if (
        callee.object.kind === "prop" &&
        callee.object.object.kind === "this"
      ) {
        const field = this.fields.get(callee.object.name);
        if (!field) {
          this.error("TSB002", callee.object, `unknown state field '${callee.object.name}'`);
          return undefined;
        }
        if (!isMap(field.type)) {
          // Not a Map field: fall through to the generic method-call rules below
          // (for example `this.admin.requireAuth()`).
        } else if (state.inConstructor) {
          this.error("TSB014", expr, `a @constructor cannot read state ('${field.name}')`);
          return undefined;
        } else {
          const key = field.type.args[0] as TypeRef;
          const value = field.type.args[1] as TypeRef;
          switch (callee.name) {
            case "get": {
              if (expr.args.length !== 1) {
                this.error("TSB009", expr, "Map.get takes exactly one key");
                return undefined;
              }
              const arg = expr.args[0] as Expr;
              const actual = this.infer(arg, key, state);
              this.expectType(actual, key, arg, "TSB003", `key of '${field.name}'`);
              return optionOf(value);
            }
            case "set": {
              if (expr.args.length !== 2) {
                this.error("TSB009", expr, "Map.set takes (key, value)");
                return undefined;
              }
              const keyArg = expr.args[0] as Expr;
              const valueArg = expr.args[1] as Expr;
              const actualKey = this.infer(keyArg, key, state);
              this.expectType(actualKey, key, keyArg, "TSB003", `key of '${field.name}'`);
              const actualValue = this.infer(valueArg, value, state);
              this.expectType(actualValue, value, valueArg, "TSB003", `value of '${field.name}'`);
              state.writesState = true;
              return { name: "void", args: [] };
            }
            case "has": {
              if (expr.args.length !== 1) {
                this.error("TSB009", expr, "Map.has takes exactly one key");
                return undefined;
              }
              const arg = expr.args[0] as Expr;
              const actual = this.infer(arg, key, state);
              this.expectType(actual, key, arg, "TSB003", `key of '${field.name}'`);
              return { name: "bool", args: [] };
            }
            default:
              this.error(
                "TSB009",
                expr,
                `Map field '${field.name}' only supports .get(key), .set(key, value) and .has(key)`,
              );
              return undefined;
          }
        }
      }

      if (callee.name === "requireAuth") {
        if (expr.args.length !== 0) {
          this.error("TSB009", expr, "requireAuth() takes no arguments");
          return undefined;
        }
        const target = this.infer(callee.object, undefined, state);
        if (!target) return undefined;
        if (target.name !== "Address") {
          this.error(
            "TSB008",
            expr,
            `requireAuth() is only available on Address values, got ${describe(target)}`,
          );
          return undefined;
        }
        if (state.inConstructor) {
          this.error("TSB013", expr, "a @constructor cannot call requireAuth()");
          return undefined;
        }
        state.hasRequireAuth = true;
        if (state.branchDepth === 0) state.hasTopLevelRequireAuth = true;
        return { name: "void", args: [] };
      }

      this.error("TSB009", expr, `unsupported method call '.${callee.name}(...)'`);
      return undefined;
    }

    this.error("TSB009", expr, "unsupported call expression");
    return undefined;
  }

  /** `to.address()` is the plain Address; `to.id()` is the u64 id of an `M...` address, or missing. */
  private inferMuxedCall(
    expr: Extract<Expr, { kind: "call" }>,
    callee: Extract<Expr, { kind: "prop" }>,
    state: FnState,
  ): TypeRef | undefined {
    this.infer(callee.object, undefined, state);
    if (callee.name === "requireAuth") {
      this.error("TSB008", expr, "requireAuth() is only available on Address values: use to.address().requireAuth()");
      return undefined;
    }
    if (callee.name !== "address" && callee.name !== "id") {
      this.error("TSB009", expr, `a MuxedAddress only supports .address() and .id(), not '.${callee.name}(...)'`);
      return undefined;
    }
    if (expr.args.length !== 0) {
      this.error("TSB009", expr, `MuxedAddress.${callee.name}() takes no arguments`);
      return undefined;
    }
    expr.muxedPart = callee.name;
    return callee.name === "address" ? { name: "Address", args: [] } : optionOf({ name: "u64", args: [] });
  }

  private tryInferVecCall(
    expr: Extract<Expr, { kind: "call" }>,
    callee: Extract<Expr, { kind: "prop" }>,
    state: FnState,
  ): TypeRef | undefined | typeof NOT_VEC {
    if (!["len", "isEmpty", "get", "push", "set"].includes(callee.name)) return NOT_VEC;
    const receiver = callee.object;
    let receiverType: TypeRef | undefined;
    let mutable = false;
    if (receiver.kind === "prop" && receiver.object.kind === "this") {
      const field = this.fields.get(receiver.name);
      if (!field) return NOT_VEC;
      if (!isVec(field.type)) return NOT_VEC;
      if (state.inConstructor) {
        this.error("TSB014", expr, `a @constructor cannot read state ('${receiver.name}')`);
        return undefined;
      }
      receiverType = field.type;
      mutable = true;
    } else if (receiver.kind === "ident") {
      const local = state.locals.get(receiver.name);
      if (!local) return NOT_VEC;
      if (!isVec(local.type)) return NOT_VEC;
      receiver.rustName = local.rustName;
      receiverType = local.type;
      mutable = !local.isConst && !local.isParam;
    } else {
      receiverType = this.infer(receiver, undefined, state);
      if (!receiverType || !isVec(receiverType)) return NOT_VEC;
      mutable = false;
    }
    if (!isVec(receiverType)) return NOT_VEC;
    const element = receiverType.args[0] as TypeRef;
    const u32 = { name: "u32", args: [] };
    switch (callee.name) {
      case "len":
        if (expr.args.length !== 0) {
          this.error("TSB009", expr, "Vec.len() takes no arguments");
          return undefined;
        }
        return u32;
      case "isEmpty":
        if (expr.args.length !== 0) {
          this.error("TSB009", expr, "Vec.isEmpty() takes no arguments");
          return undefined;
        }
        return { name: "bool", args: [] };
      case "get": {
        if (expr.args.length !== 1) {
          this.error("TSB009", expr, "Vec.get(index) takes one index");
          return undefined;
        }
        const arg = expr.args[0] as Expr;
        const actual = this.infer(arg, u32, state);
        this.expectType(actual, u32, arg, "TSB003", "index of Vec.get");
        return optionOf(element);
      }
      case "push": {
        if (expr.args.length !== 1) {
          this.error("TSB009", expr, "Vec.push(value) takes one value");
          return undefined;
        }
        if (!mutable) {
          this.error("TSB001", expr, "Vec.push needs a mutable local or a state field");
          return undefined;
        }
        const arg = expr.args[0] as Expr;
        const actual = this.infer(arg, element, state);
        this.expectType(actual, element, arg, "TSB003", "value of Vec.push");
        if (receiver.kind === "prop" && receiver.object.kind === "this") state.writesState = true;
        return { name: "void", args: [] };
      }
      case "set": {
        if (expr.args.length !== 2) {
          this.error("TSB009", expr, "Vec.set(index, value) takes an index and a value");
          return undefined;
        }
        if (!mutable) {
          this.error("TSB001", expr, "Vec.set needs a mutable local or a state field");
          return undefined;
        }
        const indexArg = expr.args[0] as Expr;
        const valueArg = expr.args[1] as Expr;
        const actualIndex = this.infer(indexArg, u32, state);
        this.expectType(actualIndex, u32, indexArg, "TSB003", "index of Vec.set");
        const actualValue = this.infer(valueArg, element, state);
        this.expectType(actualValue, element, valueArg, "TSB003", "value of Vec.set");
        if (receiver.kind === "prop" && receiver.object.kind === "this") state.writesState = true;
        return { name: "void", args: [] };
      }
      default:
        return NOT_VEC;
    }
  }

  private inferClientCall(
    expr: Extract<Expr, { kind: "call" }>,
    methodName: string,
    clientName: string,
    state: FnState,
  ): TypeRef | undefined {
    state.hasExternal = true;
    const decl = this.clients.get(clientName) as ClientDecl;
    const method = decl.methods.find((candidate) => candidate.name === methodName);
    if (!method) {
      this.error("TSB002", expr, `client '${clientName}' has no method '${methodName}'`);
      return undefined;
    }
    if (expr.args.length !== method.params.length) {
      this.error(
        "TSB003",
        expr,
        `client '${clientName}.${methodName}' expects ${method.params.length} argument(s), got ${expr.args.length}`,
      );
      return undefined;
    }
    method.params.forEach((param, index) => {
      const arg = expr.args[index] as Expr;
      const actual = this.infer(arg, param.type, state);
      this.expectType(actual, param.type, arg, "TSB003", `argument ${index + 1} of '${clientName}.${methodName}'`);
    });
    return method.returnType;
  }

  private inferEmit(expr: Extract<Expr, { kind: "call" }>, state: FnState): TypeRef | undefined {
    if (expr.args.length !== 2) {
      this.error("TSB012", expr, "emit(event, { ...fields }) takes exactly two arguments");
      return undefined;
    }
    const eventArg = expr.args[0] as Expr;
    const objectArg = expr.args[1] as Expr;
    if (eventArg.kind !== "ident") {
      this.error("TSB012", eventArg, "the first argument of emit must be an event name");
      return undefined;
    }
    const event = this.events.get(eventArg.name);
    if (!event) {
      this.error("TSB012", eventArg, `unknown event '${eventArg.name}'`);
      return undefined;
    }
    if (objectArg.kind !== "object") {
      this.error("TSB012", objectArg, "the second argument of emit must be an object literal");
      return undefined;
    }
    const byName = new Map(event.fields.map((field) => [field.name, field]));
    const seen = new Set<string>();
    for (const prop of objectArg.props) {
      if (seen.has(prop.name)) {
        this.error("TSB012", objectArg, `event '${event.name}': duplicate field '${prop.name}'`);
        continue;
      }
      seen.add(prop.name);
      const field = byName.get(prop.name);
      if (!field) {
        this.error("TSB012", objectArg, `event '${event.name}' has no field '${prop.name}'`);
        continue;
      }
      const rawActual = this.infer(prop.value, undefined, state);
      let actual = rawActual;
      if (field.optional === true && rawActual) {
        // `to_muxed_id: to.id()` passes the optional id through; any other value is present.
        if (isOption(rawActual) && prop.value.kind === "call" && prop.value.muxedPart === "id") {
          actual = rawActual.args[0] as TypeRef;
        } else {
          prop.wrapSome = true;
        }
      }
      if (
        prop.value.kind === "string" &&
        field.type.name === "Symbol" &&
        rawActual &&
        rawActual.name === "string"
      ) {
        if (!SYMBOL_LITERAL.test(prop.value.value)) {
          this.error(
            "TSB027",
            prop.value,
            `invalid Symbol literal '${prop.value.value}': use 1-32 characters from a-z, A-Z, 0-9 and _`,
          );
        } else {
          prop.value.asSymbol = true;
          actual = { name: "Symbol", args: [] };
        }
      }
      if (actual && !sameType(actual, field.type)) {
        this.error(
          "TSB012",
          objectArg,
          `event '${event.name}': field '${prop.name}' expects ${describe(field.type)}, got ${describe(actual)}`,
        );
      }
    }
    for (const field of event.fields) {
      if (!seen.has(field.name) && field.optional !== true) {
        this.error("TSB012", objectArg, `event '${event.name}': missing field '${field.name}'`);
      }
    }
    return { name: "void", args: [] };
  }

  private inferBinary(expr: Extract<Expr, { kind: "binary" }>, state: FnState): TypeRef | undefined {
    const op = expr.op;

    if (op === "&&" || op === "||") {
      const bool = { name: "bool", args: [] };
      const left = this.infer(expr.left, bool, state);
      const right = this.infer(expr.right, bool, state);
      if (left && left.name !== "bool") {
        this.error("TSB003", expr, `'${op}' expects bool operands, got ${describe(left)}`);
        return undefined;
      }
      if (right && right.name !== "bool") {
        this.error("TSB003", expr, `'${op}' expects bool operands, got ${describe(right)}`);
        return undefined;
      }
      return bool;
    }

    const isArithmetic = ["+", "-", "*", "/", "%"].includes(op);
    const isOrdering = ["<", "<=", ">", ">="].includes(op);
    const isEquality = ["===", "!==", "==", "!="].includes(op);

    let left = this.infer(expr.left, undefined, state);
    if (!left) return undefined;
    if (isOption(left)) {
      this.error("TSB011", expr.left, "this value is optional (Map.get, Vec.get and MuxedAddress.id can miss); unwrap it with '?? <default>'");
      return undefined;
    }
    const right = this.infer(expr.right, left, state);
    if (!right) return undefined;

    // A literal on the left did not know its type yet; retry with the right operand's type.
    if (
      (expr.left.kind === "number" || expr.left.kind === "unary") &&
      !sameType(left, right) &&
      isInteger(right)
    ) {
      const retyped = this.infer(expr.left, right, state);
      if (retyped) left = retyped;
    }

    if (!sameType(left, right)) {
      this.error(
        "TSB003",
        expr,
        `type mismatch: ${describe(left)} ${op} ${describe(right)}`,
      );
      return undefined;
    }

    if (isArithmetic) {
      if (!isInteger(left)) {
        this.error("TSB003", expr, `'${op}' expects integers, got ${describe(left)}`);
        return undefined;
      }
      return left;
    }
    if (isOrdering) {
      if (!isInteger(left)) {
        this.error("TSB003", expr, `'${op}' expects integers, got ${describe(left)}`);
        return undefined;
      }
      return { name: "bool", args: [] };
    }
    if (isEquality) {
      if (!isScalar(left) && !this.enums.has(left.name)) {
        this.error("TSB003", expr, `'${op}' cannot compare ${describe(left)} values`);
        return undefined;
      }
      return { name: "bool", args: [] };
    }
    this.error("TSB009", expr, `unsupported operator '${op}'`);
    return undefined;
  }
}
