import type { Expr, Stmt } from "./ast.js";
import type { ContractIR, IRFunction, IRStateField, IRStruct } from "./ir.js";
import { isVec, type TypeRef } from "./types.js";

/** A deterministic behavior expectation derived from the AST with default arguments. */
export interface BehaviorPlan {
  fn: IRFunction;
  kind: "error" | "value";
  /** Error variant for kind === "error". */
  variant?: string;
  /** Rust expression for the expected return value for kind === "value". */
  rustValue?: string;
}

type StaticValue =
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
 * Evaluates methods with the generated default arguments and the state produced by the default
 * constructor. When the path is fully deterministic it yields a plan: a concrete contract error
 * or a concrete return value. Anything unknown (external calls, unknown branches, loops that
 * could run) aborts that method's plan, so the generated assertions never guess.
 */
export function planBehaviorAssertions(ir: ContractIR): BehaviorPlan[] {
  const simulator = new Simulator(ir);
  const initial = simulator.defaultState();
  if (!initial) return [];
  const plans: BehaviorPlan[] = [];
  for (const fn of ir.functions) {
    if (fn.isConstructor) continue;
    const env: SimEnv = { state: cloneState(initial), locals: new Map() };
    for (const param of fn.params) {
      env.locals.set(param.name, simulator.defaultStatic(param.type));
    }
    const outcome = simulator.execBlock(fn.body, env);
    if (outcome.flow === "error") {
      plans.push({ fn, kind: "error", variant: outcome.variant });
      continue;
    }
    if (outcome.flow === "return" && outcome.hasValue && !fn.returnsResult) {
      const rustValue = simulator.formatValue(outcome.value, fn.returnType);
      if (rustValue !== undefined) plans.push({ fn, kind: "value", rustValue });
    }
  }
  return plans;
}

function cloneState(state: Map<string, StaticValue | undefined>): Map<string, StaticValue | undefined> {
  const copy = new Map<string, StaticValue | undefined>();
  for (const [key, value] of state) copy.set(key, cloneValue(value));
  return copy;
}

class Simulator {
  private readonly structs = new Map<string, IRStruct>();
  private readonly ctorFn: IRFunction | undefined;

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
    if (!this.ctorFn) return state;
    const env: SimEnv = { state, locals: new Map() };
    for (const param of this.ctorFn.params) {
      env.locals.set(param.name, this.defaultStatic(param.type));
    }
    const outcome = this.execBlock(this.ctorFn.body, env);
    if (outcome.flow !== "continue") return undefined;
    return state;
  }

  formatValue(value: StaticValue | undefined, type: TypeRef): string | undefined {
    if (value === undefined) return undefined;
    if (value.t === "int") {
      switch (type.name) {
        case "u32":
          return `${value.v}u32`;
        case "u64":
          return `${value.v}u64`;
        case "i64":
          return `${value.v}i64`;
        case "i128":
          return `${value.v}i128`;
        default:
          return undefined;
      }
    }
    if (value.t === "bool") return value.v ? "true" : "false";
    if (value.t === "str" && type.name === "string") {
      return `soroban_sdk::String::from_str(&env, "${value.v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}")`;
    }
    return undefined;
  }

  execBlock(stmts: Stmt[], env: SimEnv): Exec {
    for (const stmt of stmts) {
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
        env.locals.set(name, value);
        return { flow: "continue" };
      }
      case "assign": {
        const value = this.evalExpr(stmt.value, env);
        if (stmt.target.kind === "state") {
          env.state.set(stmt.target.name, value);
        } else {
          env.locals.set(stmt.target.rustName ?? stmt.target.name, value);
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
          for (const item of iterable.items) {
            env.locals.set(stmt.rustName ?? stmt.name, item);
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
    if (callee.kind === "ident") return callee.name === "emit";
    if (callee.kind !== "prop") return false;
    if (callee.name === "requireAuth") return true;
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
        // Vec.set mutates an index; treat the vector as unknown afterwards.
        env.state.set(field.name, undefined);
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
    switch (expr.kind) {
      case "number": {
        const raw = expr.raw.replace(/_/g, "").replace(/n$/, "");
        try {
          return { t: "int", v: BigInt(raw) };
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
        return env.locals.get(name);
      }
      case "prop": {
        if (expr.enumOf) return undefined;
        if (expr.object.kind === "this") {
          if (!env.state.has(expr.name)) return undefined;
          return env.state.get(expr.name);
        }
        const object = this.evalExpr(expr.object, env);
        if (object?.t === "struct") return object.fields.get(expr.name);
        return undefined;
      }
      case "unary": {
        const operand = this.evalExpr(expr.operand, env);
        if (operand === undefined) return undefined;
        if (expr.op === "!" && operand.t === "bool") return { t: "bool", v: !operand.v };
        if (expr.op === "-" && operand.t === "int") return { t: "int", v: -operand.v };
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
        for (const prop of expr.props) fields.set(prop.name, this.evalExpr(prop.value, env));
        return { t: "struct", fields };
      }
      case "array": {
        const items: StaticValue[] = [];
        for (const element of expr.elements) {
          const value = this.evalExpr(element, env);
          if (value === undefined) return undefined;
          items.push(value);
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
    if (left === undefined || right === undefined) return undefined;
    if (left.t === "int" && right.t === "int") {
      switch (op) {
        case "+":
          return { t: "int", v: left.v + right.v };
        case "-":
          return { t: "int", v: left.v - right.v };
        case "*":
          return { t: "int", v: left.v * right.v };
        case "/":
          return right.v === 0n ? undefined : { t: "int", v: left.v / right.v };
        case "%":
          return right.v === 0n ? undefined : { t: "int", v: left.v % right.v };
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
    if (callee.kind !== "prop") return undefined;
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
          const value = expr.args[1] ? this.evalExpr(expr.args[1], env) : undefined;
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
          const value = expr.args[0] ? this.evalExpr(expr.args[0], env) : undefined;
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
          const value = expr.args[0] ? this.evalExpr(expr.args[0], env) : undefined;
          if (value === undefined) return undefined;
          local.items.push(value);
          return undefined;
        }
      }
    }
    return undefined;
  }
}
