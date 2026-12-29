import type { Expr, Stmt } from "./ast.js";
import type { ContractIR, IRFunction, IRStateField, IRStruct } from "./ir.js";
import { isVec, type TypeRef } from "./types.js";

/** One parameter replaced by a non-default value in a behavior case. */
export interface BehaviorOverride {
  index: number;
  value: StaticValue;
}

/** A deterministic behavior expectation derived from the AST for one argument vector. */
export interface BehaviorPlan {
  fn: IRFunction;
  kind: "error" | "value";
  /** Error variant for kind === "error". */
  variant?: string;
  /** Rust expression for the expected return value for kind === "value". Undefined for a void success. */
  rustValue?: string;
  /** True for the all-default argument vector (keeps the historical test names). */
  isDefault: boolean;
  /** Parameters that differ from the generated defaults, in parameter order. */
  overrides: BehaviorOverride[];
}

/** A concrete value produced by the static evaluator. */
export type StaticValue =
  | { t: "int"; v: bigint }
  | { t: "bool"; v: boolean }
  | { t: "str"; v: string }
  | { t: "enum"; v: string }
  | { t: "struct"; fields: Map<string, StaticValue | undefined> }
  | { t: "vec"; items: StaticValue[] }
  | { t: "map"; entries: Map<string, StaticValue | undefined> }
  | { t: "missing" };

type Exec =
  | { flow: "continue" }
  | { flow: "error"; variant: string }
  | { flow: "return"; hasValue: boolean; value?: StaticValue }
  | { flow: "unknown" };

interface SimEnv {
  state: Map<string, StaticValue | undefined>;
  locals: Map<string, StaticValue | undefined>;
}

const MAX_LOOP_ITEMS = 16;

function keyOf(value: StaticValue): string | undefined {
  switch (value.t) {
    case "int":
      return `i:${value.v}`;
    case "bool":
      return `b:${value.v}`;
    case "str":
      return `s:${value.v}`;
    case "enum":
      return `e:${value.v}`;
    default:
      return undefined;
  }
}

function cloneValue(value: StaticValue | undefined): StaticValue | undefined {
  if (value === undefined) return undefined;
  switch (value.t) {
    case "struct": {
      const fields = new Map<string, StaticValue | undefined>();
      for (const [name, field] of value.fields) fields.set(name, cloneValue(field));
      return { t: "struct", fields };
    }
    case "vec":
      return { t: "vec", items: value.items.map((item) => cloneValue(item) as StaticValue) };
    case "map": {
      const entries = new Map<string, StaticValue | undefined>();
      for (const [key, entry] of value.entries) entries.set(key, cloneValue(entry));
      return { t: "map", entries };
    }
    default:
      return { ...value };
  }
}

function cloneEnv(env: SimEnv): SimEnv {
  const state = new Map<string, StaticValue | undefined>();
  for (const [key, value] of env.state) state.set(key, cloneValue(value));
  const locals = new Map<string, StaticValue | undefined>();
  for (const [key, value] of env.locals) locals.set(key, cloneValue(value));
  return { state, locals };
}

/**
 * Evaluates every method against the state produced by the default constructor, once with the
 * generated default arguments and then once per parameter replaced by a non-default value.
 * When a path is fully deterministic it yields a plan: a concrete contract error, a concrete
 * return value (including a success for methods that return Result) or a void success.
 * Anything unknown (external calls, unknown branches, loops that could run) or able to trap on
 * the host aborts that case, so the generated assertions never guess.
 */
export function planBehaviorAssertions(ir: ContractIR): BehaviorPlan[] {
  const simulator = new Simulator(ir);
  const initial = simulator.defaultState();
  if (!initial) return [];
  const plans: BehaviorPlan[] = [];
  for (const fn of ir.functions) {
    if (fn.isConstructor) continue;
    for (const vector of argumentVectors(ir, simulator, fn)) {
      const plan = simulateCall(ir, simulator, fn, initial, vector);
      if (plan) plans.push(plan);
    }
  }
  return plans;
}

interface ArgumentVector {
  values: (StaticValue | undefined)[];
  overrides: BehaviorOverride[];
  isDefault: boolean;
}

/**
 * Default arguments, one vector per parameter that has a renderable non-default value, and — when
 * at least two parameters have one — a single vector combining all the alternates.
 */
function argumentVectors(ir: ContractIR, simulator: Simulator, fn: IRFunction): ArgumentVector[] {
  const defaults = fn.params.map((param) => simulator.defaultStatic(param.type));
  const vectors: ArgumentVector[] = [{ values: defaults, overrides: [], isDefault: true }];
  const seen = new Set<string>([vectorKey(defaults)]);
  const alternates: BehaviorOverride[] = [];
  fn.params.forEach((param, index) => {
    const alternate = simulator.alternateStatic(param.type);
    if (alternate === undefined) return;
    if (formatStaticArg(ir, alternate, param.type) === undefined) return;
    alternates.push({ index, value: alternate });
    const values = defaults.slice();
    values[index] = alternate;
    const key = vectorKey(values);
    if (seen.has(key)) return;
    seen.add(key);
    vectors.push({ values, overrides: [{ index, value: alternate }], isDefault: false });
  });
  if (alternates.length >= 2) {
    const values = defaults.slice();
    for (const alternate of alternates) values[alternate.index] = alternate.value;
    const key = vectorKey(values);
    if (!seen.has(key)) {
      seen.add(key);
      vectors.push({ values, overrides: alternates, isDefault: false });
    }
  }
  return vectors;
}

function vectorKey(values: (StaticValue | undefined)[]): string {
  return values.map((value) => staticKey(value)).join("|");
}

function staticKey(value: StaticValue | undefined): string {
  if (value === undefined) return "?";
  switch (value.t) {
    case "int":
      return `i${value.v}`;
    case "bool":
      return value.v ? "b1" : "b0";
    case "str":
      return `s${JSON.stringify(value.v)}`;
    case "enum":
      return `e${value.v}`;
    case "missing":
      return "m";
    case "vec":
      return `v[${value.items.map((item) => staticKey(item)).join(",")}]`;
    case "struct":
      return `{${[...value.fields].map(([name, field]) => `${name}:${staticKey(field)}`).join(",")}}`;
    case "map":
      return `m{${[...value.entries].map(([key, entry]) => `${key}:${staticKey(entry)}`).join(",")}}`;
  }
}

function simulateCall(
  ir: ContractIR,
  simulator: Simulator,
  fn: IRFunction,
  initial: Map<string, StaticValue | undefined>,
  vector: ArgumentVector,
): BehaviorPlan | undefined {
  const env: SimEnv = { state: cloneState(initial), locals: new Map() };
  fn.params.forEach((param, index) => {
    env.locals.set(param.name, cloneValue(vector.values[index]));
  });
  simulator.reset();
  const outcome = simulator.execBlock(fn.body, env);
  if (simulator.mayTrap) return undefined;
  const base = { fn, isDefault: vector.isDefault, overrides: vector.overrides };
  if (outcome.flow === "error") {
    return { ...base, kind: "error", variant: outcome.variant };
  }
  if (outcome.flow === "return" && outcome.hasValue) {
    const rustValue = formatStaticArg(ir, outcome.value, fn.returnType);
    return rustValue === undefined ? undefined : { ...base, kind: "value", rustValue };
  }
  // A void method that throws returns Ok(()) when it falls through or hits a bare return.
  if (fn.returnsResult && fn.returnType.name === "void") {
    if (outcome.flow === "return" || outcome.flow === "continue") {
      return { ...base, kind: "value" };
    }
  }
  return undefined;
}

/** Renders a simulated value as a Rust expression for the generated tests. */
export function formatStaticArg(
  ir: ContractIR,
  value: StaticValue | undefined,
  type: TypeRef,
): string | undefined {
  if (value === undefined) return undefined;
  if (value.t === "int") {
    const limits: Record<string, [bigint, bigint]> = {
      u32: [0n, 4_294_967_295n],
      u64: [0n, 18_446_744_073_709_551_615n],
      i64: [-9_223_372_036_854_775_808n, 9_223_372_036_854_775_807n],
      i128: [
        -170_141_183_460_469_231_731_687_303_715_884_105_728n,
        170_141_183_460_469_231_731_687_303_715_884_105_727n,
      ],
    };
    const range = limits[type.name];
    if (!range || value.v < range[0] || value.v > range[1]) return undefined;
    return `${value.v}${type.name}`;
  }
  if (value.t === "bool") return value.v ? "true" : "false";
  if (value.t === "str" && type.name === "string") {
    return `soroban_sdk::String::from_str(&env, "${value.v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}")`;
  }
  if (value.t === "enum") {
    const decl = ir.enums.find((candidate) => candidate.name === type.name);
    const variant = decl?.variants.find(
      (candidate) => candidate.name === value.v && candidate.fields.length === 0,
    );
    if (!decl || !variant) return undefined;
    return `crate::${decl.name}::${variant.name}`;
  }
  if (value.t === "struct") {
    const struct = ir.structs.find((candidate) => candidate.name === type.name);
    if (!struct) return undefined;
    const parts: string[] = [];
    for (const field of struct.fields) {
      const rendered = formatStaticArg(ir, value.fields.get(field.name), field.type);
      if (rendered === undefined) return undefined;
      parts.push(`${field.name}: ${rendered}`);
    }
    return `crate::${struct.name} { ${parts.join(", ")} }`;
  }
  return undefined;
}

function cloneState(state: Map<string, StaticValue | undefined>): Map<string, StaticValue | undefined> {
  const copy = new Map<string, StaticValue | undefined>();
  for (const [key, value] of state) copy.set(key, cloneValue(value));
  return copy;
}

const MAX_SIM_STEPS = 200_000;
const MAX_SAFE_INT = 4_294_967_295n;

class Simulator {
  private readonly structs = new Map<string, IRStruct>();
  private readonly ctorFn: IRFunction | undefined;
  /** Set when an evaluated operation could abort on the host (overflow, /0, unset state, auth twice). */
  mayTrap = false;
  private authCalls = 0;
  private steps = 0;
  private assigned = new Set<string>();
  private ctorAssigned = new Set<string>();

  reset(): void {
    this.mayTrap = false;
    this.authCalls = 0;
    this.steps = 0;
    this.assigned = new Set(this.ctorAssigned);
  }

  private int(v: bigint): StaticValue {
    // Types are not tracked in the simulator: stay inside the range shared by u32 and stay non-negative.
    if (v < 0n || v > MAX_SAFE_INT) this.mayTrap = true;
    return { t: "int", v };
  }

  private tick(): boolean {
    this.steps += 1;
    if (this.steps > MAX_SIM_STEPS) {
      this.mayTrap = true;
      return false;
    }
    return true;
  }

  constructor(private readonly ir: ContractIR) {
    for (const struct of ir.structs) this.structs.set(struct.name, struct);
    this.ctorFn = ir.functions.find((fn) => fn.isConstructor);
  }

  defaultStatic(type: TypeRef): StaticValue | undefined {
    switch (type.name) {
      case "u32":
      case "u64":
      case "i64":
      case "i128":
        return { t: "int", v: 0n };
      case "bool":
        return { t: "bool", v: false };
      case "string":
        return { t: "str", v: "s" };
      case "Symbol":
        return undefined;
      case "Address":
        return undefined;
      default: {
        if (isVec(type)) return { t: "vec", items: [] };
        const enumDecl = this.ir.enums.find((candidate) => candidate.name === type.name);
        if (enumDecl?.variants[0]) return { t: "enum", v: enumDecl.variants[0].name };
        const struct = this.structs.get(type.name);
        if (struct) {
          const fields = new Map<string, StaticValue | undefined>();
          for (const field of struct.fields) fields.set(field.name, this.defaultStatic(field.type));
          return { t: "struct", fields };
        }
        return undefined;
      }
    }
  }

  private defaultStateField(field: IRStateField): StaticValue | undefined {
    if (field.isMap) return { t: "map", entries: new Map() };
    if (isVec(field.type)) return { t: "vec", items: [] };
    switch (field.type.name) {
      case "u32":
      case "u64":
      case "i64":
      case "i128":
        return { t: "int", v: 0n };
      case "bool":
        return { t: "bool", v: false };
      default:
        return undefined;
    }
  }

  /** State after running the constructor with the default arguments, or undefined if unknown. */
  defaultState(): Map<string, StaticValue | undefined> | undefined {
    const state = new Map<string, StaticValue | undefined>();
    for (const field of this.ir.state) state.set(field.name, this.defaultStateField(field));
    this.reset();
    this.assigned = new Set();
    if (!this.ctorFn) {
      this.ctorAssigned = new Set();
      return state;
    }
    const env: SimEnv = { state, locals: new Map() };
    for (const param of this.ctorFn.params) {
      env.locals.set(param.name, this.defaultStatic(param.type));
    }
    const outcome = this.execBlock(this.ctorFn.body, env);
    if (outcome.flow !== "continue" || this.mayTrap) return undefined;
    this.ctorAssigned = new Set(this.assigned);
    return state;
  }

  /** A non-default value for a parameter type, when one can be rendered for the tests. */
  alternateStatic(type: TypeRef): StaticValue | undefined {
    switch (type.name) {
      case "u32":
      case "u64":
      case "i64":
      case "i128":
        return { t: "int", v: 1n };
      case "bool":
        return { t: "bool", v: true };
      case "string":
        return { t: "str", v: "t" };
      case "Symbol":
      case "Address":
        return undefined;
      default: {
        if (isVec(type)) return undefined;
        const enumDecl = this.ir.enums.find((candidate) => candidate.name === type.name);
        if (enumDecl) {
          const variant = enumDecl.variants.find(
            (candidate) => candidate.fields.length === 0 && candidate.name !== enumDecl.variants[0]?.name,
          );
          return variant ? { t: "enum", v: variant.name } : undefined;
        }
        const struct = this.structs.get(type.name);
        if (struct) {
          const fields = new Map<string, StaticValue | undefined>();
          for (const field of struct.fields) {
            const alternate = this.alternateStatic(field.type);
            if (alternate === undefined) return undefined;
            fields.set(field.name, alternate);
          }
          return { t: "struct", fields };
        }
        return undefined;
      }
    }
  }

  execBlock(stmts: Stmt[], env: SimEnv): Exec {
    for (const stmt of stmts) {
      if (this.mayTrap || !this.tick()) return { flow: "unknown" };
      const result = this.execStmt(stmt, env);
      if (result.flow !== "continue") return result;
    }
    return { flow: "continue" };
  }

  private execStmt(stmt: Stmt, env: SimEnv): Exec {
    switch (stmt.kind) {
      case "var": {
        const name = stmt.rustName ?? stmt.name;
        const value = this.evalExpr(stmt.init, env);
        env.locals.set(name, cloneValue(value));
        return { flow: "continue" };
      }
      case "assign": {
        const value = this.evalExpr(stmt.value, env);
        if (stmt.target.kind === "state") {
          env.state.set(stmt.target.name, cloneValue(value));
          this.assigned.add(stmt.target.name);
        } else {
          env.locals.set(stmt.target.rustName ?? stmt.target.name, cloneValue(value));
        }
        return { flow: "continue" };
      }
      case "expr": {
        if (this.execExprStmt(stmt.expr, env)) return { flow: "continue" };
        return { flow: "unknown" };
      }
      case "return": {
        if (!stmt.value) return { flow: "return", hasValue: false };
        return { flow: "return", hasValue: true, value: this.evalExpr(stmt.value, env) };
      }
      case "throw":
        return { flow: "error", variant: stmt.variant };
      case "if": {
        const test = this.evalExpr(stmt.test, env);
        if (test === undefined || test.t !== "bool") return { flow: "unknown" };
        return this.execBlock(test.v ? stmt.then : (stmt.else ?? []), env);
      }
      case "while": {
        const test = this.evalExpr(stmt.test, env);
        if (test?.t === "bool" && test.v === false) return { flow: "continue" };
        return { flow: "unknown" };
      }
      case "for": {
        if (stmt.init) {
          const init = this.execStmt(stmt.init, env);
          if (init.flow !== "continue") return init;
        }
        const test = this.evalExpr(stmt.test, env);
        if (test?.t === "bool" && test.v === false) return { flow: "continue" };
        return { flow: "unknown" };
      }
      case "forOf": {
        const iterable = this.evalExpr(stmt.iterable, env);
        if (iterable?.t === "vec" && iterable.items.length === 0) return { flow: "continue" };
        if (iterable?.t === "vec" && iterable.items.length <= MAX_LOOP_ITEMS) {
          const snapshot = iterable.items.map((item) => cloneValue(item) as StaticValue);
          for (const item of snapshot) {
            if (this.mayTrap || !this.tick()) return { flow: "unknown" };
            env.locals.set(stmt.rustName ?? stmt.name, cloneValue(item));
            const body = this.execBlock(stmt.body, env);
            if (body.flow === "error" || body.flow === "return") return body;
            if (body.flow !== "continue") return { flow: "unknown" };
          }
          return { flow: "continue" };
        }
        return { flow: "unknown" };
      }
      case "switch":
        return { flow: "unknown" };
      default:
        return { flow: "unknown" };
    }
  }

  /** Returns true when the expression statement was understood and has no unknown effect. */
  private execExprStmt(expr: Expr, env: SimEnv): boolean {
    if (expr.kind !== "call") return false;
    const callee = expr.callee;
    if (callee.kind === "ident") {
      if (callee.name !== "emit") return false;
      for (const arg of expr.args.slice(1)) this.evalExpr(arg, env);
      return true;
    }
    if (callee.kind !== "prop") return false;
    if (callee.name === "requireAuth") {
      this.evalExpr(callee.object, env);
      this.authCalls += 1;
      if (this.authCalls > 1) this.mayTrap = true;
      return true;
    }
    if (callee.object.kind === "prop" && callee.object.object.kind === "this") {
      const object = callee.object;
      const field = this.ir.state.find((candidate) => candidate.name === object.name);
      if (!field) return false;
      if (field.isMap && callee.name === "set") {
        this.evalCall(expr, env);
        return true;
      }
      if (isVec(field.type) && callee.name === "push") {
        this.evalCall(expr, env);
        return true;
      }
      if (isVec(field.type) && callee.name === "set") {
        // Vec.set traps on an out-of-range index; treat the vector as unknown afterwards.
        env.state.set(field.name, undefined);
        this.mayTrap = true;
        return true;
      }
    }
    if (callee.object.kind === "ident") {
      if (callee.name === "push" && env.locals.get(callee.object.rustName ?? callee.object.name)?.t === "vec") {
        this.evalCall(expr, env);
        return true;
      }
    }
    return false;
  }

  private evalExpr(expr: Expr, env: SimEnv): StaticValue | undefined {
    if (this.mayTrap || !this.tick()) return undefined;
    switch (expr.kind) {
      case "number": {
        const raw = expr.raw.replace(/_/g, "").replace(/n$/, "");
        try {
          return this.int(BigInt(raw));
        } catch {
          return undefined;
        }
      }
      case "bool":
        return { t: "bool", v: expr.value };
      case "string":
        return expr.asSymbol ? undefined : { t: "str", v: expr.value };
      case "ident": {
        const name = expr.rustName ?? expr.name;
        if (!env.locals.has(name)) return undefined;
        return cloneValue(env.locals.get(name));
      }
      case "prop": {
        if (expr.enumOf) {
          const decl = this.ir.enums.find((candidate) => candidate.name === expr.enumOf);
          const variant = decl?.variants.find(
            (candidate) => candidate.fields.length === 0 && candidate.name === expr.name,
          );
          return variant ? { t: "enum", v: variant.name } : undefined;
        }
        if (expr.object.kind === "this") {
          if (!env.state.has(expr.name)) return undefined;
          const field = this.ir.state.find((candidate) => candidate.name === expr.name);
          if (
            field &&
            this.defaultStateField(field) === undefined &&
            !this.assigned.has(expr.name)
          ) {
            // Reading an unset non-default state entry unwraps/traps on the host.
            this.mayTrap = true;
          }
          return cloneValue(env.state.get(expr.name));
        }
        const object = this.evalExpr(expr.object, env);
        if (object?.t === "struct") return cloneValue(object.fields.get(expr.name));
        return undefined;
      }
      case "unary": {
        const operand = this.evalExpr(expr.operand, env);
        if (operand === undefined) return undefined;
        if (expr.op === "!" && operand.t === "bool") return { t: "bool", v: !operand.v };
        if (expr.op === "-" && operand.t === "int") return this.int(-operand.v);
        return undefined;
      }
      case "binary":
        return this.evalBinary(expr.op, expr.left, expr.right, env);
      case "nullish": {
        const left = this.evalExpr(expr.left, env);
        if (left === undefined) return undefined;
        if (left.t === "missing") return this.evalExpr(expr.right, env);
        return left;
      }
      case "object": {
        const fields = new Map<string, StaticValue | undefined>();
        for (const prop of expr.props) {
          fields.set(prop.name, cloneValue(this.evalExpr(prop.value, env)));
        }
        return { t: "struct", fields };
      }
      case "array": {
        const items: StaticValue[] = [];
        for (const element of expr.elements) {
          const value = this.evalExpr(element, env);
          if (value === undefined) return undefined;
          items.push(cloneValue(value) as StaticValue);
        }
        return { t: "vec", items };
      }
      case "call":
        return this.evalCall(expr, env);
      default:
        return undefined;
    }
  }

  private evalBinary(op: string, leftExpr: Expr, rightExpr: Expr, env: SimEnv): StaticValue | undefined {
    if (op === "&&" || op === "||") {
      const left = this.evalExpr(leftExpr, env);
      if (left === undefined || left.t !== "bool") return undefined;
      if (op === "&&" && !left.v) return { t: "bool", v: false };
      if (op === "||" && left.v) return { t: "bool", v: true };
      const right = this.evalExpr(rightExpr, env);
      if (right === undefined || right.t !== "bool") return undefined;
      return { t: "bool", v: op === "&&" ? right.v : right.v };
    }
    const left = this.evalExpr(leftExpr, env);
    const right = this.evalExpr(rightExpr, env);
    if (left === undefined || right === undefined) {
      if (!["==", "!=", "===", "!==", "<", "<=", ">", ">="].includes(op)) this.mayTrap = true;
      return undefined;
    }
    if (left.t === "int" && right.t === "int") {
      switch (op) {
        case "+":
          return this.int(left.v + right.v);
        case "-":
          return this.int(left.v - right.v);
        case "*":
          return this.int(left.v * right.v);
        case "/":
          if (right.v === 0n) this.mayTrap = true;
          return right.v === 0n ? undefined : this.int(left.v / right.v);
        case "%":
          if (right.v === 0n) this.mayTrap = true;
          return right.v === 0n ? undefined : this.int(left.v % right.v);
        case "<":
          return { t: "bool", v: left.v < right.v };
        case "<=":
          return { t: "bool", v: left.v <= right.v };
        case ">":
          return { t: "bool", v: left.v > right.v };
        case ">=":
          return { t: "bool", v: left.v >= right.v };
        case "==":
        case "===":
          return { t: "bool", v: left.v === right.v };
        case "!=":
        case "!==":
          return { t: "bool", v: left.v !== right.v };
        default:
          return undefined;
      }
    }
    if (left.t === "bool" && right.t === "bool") {
      if (op === "==" || op === "===") return { t: "bool", v: left.v === right.v };
      if (op === "!=" || op === "!==") return { t: "bool", v: left.v !== right.v };
      return undefined;
    }
    if (left.t === "str" && right.t === "str") {
      if (op === "==" || op === "===") return { t: "bool", v: left.v === right.v };
      if (op === "!=" || op === "!==") return { t: "bool", v: left.v !== right.v };
      return undefined;
    }
    if (left.t === "enum" && right.t === "enum") {
      if (op === "==" || op === "===") return { t: "bool", v: left.v === right.v };
      if (op === "!=" || op === "!==") return { t: "bool", v: left.v !== right.v };
      return undefined;
    }
    return undefined;
  }

  private evalCall(expr: Extract<Expr, { kind: "call" }>, env: SimEnv): StaticValue | undefined {
    const callee = expr.callee;
    for (const arg of expr.args) this.evalExpr(arg, env);
    // unwrapCall may return Err from the method.
    if (callee.kind === "ident" && callee.name === "unwrapCall") this.mayTrap = true;
    if (callee.kind !== "prop") return undefined;
    // The parts of a MuxedAddress argument are unknown here, but reading them cannot trap.
    if (expr.muxedPart !== undefined) return undefined;
    const fieldName = callee.object.kind === "prop" && callee.object.object.kind === "this" ? callee.object.name : undefined;
    if (fieldName !== undefined) {
      const field = this.ir.state.find((candidate) => candidate.name === fieldName);
      if (!field) return undefined;
      if (field.isMap) {
        const map = env.state.get(fieldName);
        if (map === undefined) {
          // Unknown map: has() on an unknown map is not deterministic unless the key is missing.
          if (callee.name === "has") return undefined;
          return undefined;
        }
        if (map.t !== "map") return undefined;
        const keyExpr = expr.args[0];
        const keyValue = keyExpr ? this.evalExpr(keyExpr, env) : undefined;
        const key = keyValue ? keyOf(keyValue) : undefined;
        if (callee.name === "has") {
          if (map.entries.size === 0) return { t: "bool", v: false };
          if (key === undefined) return undefined;
          return { t: "bool", v: map.entries.has(key) };
        }
        if (callee.name === "get") {
          if (map.entries.size === 0) return { t: "missing" };
          if (key === undefined) return undefined;
          return map.entries.has(key) ? (map.entries.get(key) ?? undefined) : { t: "missing" };
        }
        if (callee.name === "set") {
          const value = expr.args[1] ? cloneValue(this.evalExpr(expr.args[1], env)) : undefined;
          if (key === undefined) {
            // A write with an unknown key makes the map unknown for later reads.
            env.state.set(fieldName, undefined);
            return undefined;
          }
          if (!(map.t === "map")) return undefined;
          map.entries.set(key, value);
          return undefined;
        }
        return undefined;
      }
      if (isVec(field.type)) {
        const vec = env.state.get(fieldName);
        if (callee.name === "push") {
          const value = expr.args[0] ? cloneValue(this.evalExpr(expr.args[0], env)) : undefined;
          if (vec?.t === "vec" && value !== undefined) {
            vec.items.push(value);
            return undefined;
          }
          env.state.set(fieldName, undefined);
          return undefined;
        }
        if (vec?.t !== "vec") return undefined;
        if (callee.name === "len" || callee.name === "isEmpty") {
          const length = vec.items.length;
          return callee.name === "len"
            ? { t: "int", v: BigInt(length) }
            : { t: "bool", v: length === 0 };
        }
        if (callee.name === "get") {
          const index = expr.args[0] ? this.evalExpr(expr.args[0], env) : undefined;
          if (vec.items.length === 0) return { t: "missing" };
          if (index?.t !== "int") return undefined;
          const idx = Number(index.v);
          if (!Number.isInteger(idx) || idx < 0 || idx >= vec.items.length) {
            if (index.v < 0n || index.v >= BigInt(vec.items.length)) return { t: "missing" };
            return undefined;
          }
          return vec.items[idx];
        }
        return undefined;
      }
    }
    // Local Vec method calls (len/get/isEmpty/push) and reads of local maps/vecs.
    if (callee.object.kind === "ident") {
      const local = env.locals.get(callee.object.rustName ?? callee.object.name);
      if (local?.t === "vec") {
        if (callee.name === "len") return { t: "int", v: BigInt(local.items.length) };
        if (callee.name === "isEmpty") return { t: "bool", v: local.items.length === 0 };
        if (callee.name === "get") {
          const index = expr.args[0] ? this.evalExpr(expr.args[0], env) : undefined;
          if (local.items.length === 0) return { t: "missing" };
          if (index?.t !== "int") return undefined;
          const idx = Number(index.v);
          if (idx < 0 || idx >= local.items.length) return { t: "missing" };
          return local.items[idx];
        }
        if (callee.name === "push") {
          const value = expr.args[0] ? cloneValue(this.evalExpr(expr.args[0], env)) : undefined;
          if (value === undefined) {
            // Unknown element: the Vec is unknown from here on.
            env.locals.set(callee.object.rustName ?? callee.object.name, undefined);
            return undefined;
          }
          local.items.push(value);
          return undefined;
        }
      }
    }
    // Anything else (a client call) runs code we cannot see: it may trap.
    this.mayTrap = true;
    return undefined;
  }
}
