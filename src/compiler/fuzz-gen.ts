// Deterministic differential fuzzer for the TypeScript subset: generates random contracts with
// integer arithmetic, lists, maps, loops, break/continue and repeated local names, renders them
// as valid tsoroban TypeScript, and evaluates the same AST with a JavaScript reference model.
// scripts/differential-fuzz.mjs compiles the contracts and compares host results with this model.
// Address contracts live in fuzz-addr.ts and are combined into the same corpus.

import { generateAddressContract } from "./fuzz-addr.js";

export type FuzzIntType = "u32" | "i64" | "i128";

/** What a contract exercises: integer arithmetic (generated per int type) or Address semantics. */
export type FuzzContractKind = "int" | "address";

export type FuzzValueType = FuzzIntType | "bool" | "address";

export class TrapError extends Error {}

export interface FuzzCase {
  /**
   * Three arguments. For int contracts they are the values of (x, y, z); for address contracts
   * (a, b) are small address ids (0, 1, 2 are generated accounts, 3 is the contract address) and
   * the third argument is the u32 `n`.
   */
  args: [number, number, number];
  outcome: { kind: "value"; value: number; valueType: FuzzValueType } | { kind: "trap" };
}

export interface FuzzFunction {
  name: string;
  cases: FuzzCase[];
}

export interface FuzzContract {
  name: string;
  kind: FuzzContractKind;
  /** Integer type of an int contract. */
  intType?: FuzzIntType;
  source: string;
  functions: FuzzFunction[];
  initial?: { a: number; b: number; list: number[] };
}

export interface FuzzCorpus {
  contracts: FuzzContract[];
  stats: { functions: number; cases: number; traps: number; contracts: number; kinds: Record<string, number> };
}

type VecRef = { kind: "state" } | { kind: "local"; name: string };

type ScalarType = FuzzIntType | "bool";

type Expr =
  | { kind: "num"; ty: FuzzIntType; value: number }
  | { kind: "bool"; ty: "bool"; value: boolean }
  | { kind: "arg"; ty: FuzzIntType; name: "x" | "y" | "z" }
  | { kind: "local"; ty: ScalarType; name: string }
  | { kind: "state"; ty: FuzzIntType; name: "a" | "b" }
  | { kind: "bin"; ty: ScalarType; op: string; left: Expr; right: Expr }
  | { kind: "not"; ty: "bool"; operand: Expr }
  | { kind: "mapget"; ty: FuzzIntType; key: Expr; fallback: Expr }
  | { kind: "maphas"; ty: "bool"; key: Expr }
  | { kind: "vecget"; ty: FuzzIntType; vec: VecRef; index: Expr; fallback: Expr }
  | { kind: "veclen"; ty: FuzzIntType; vec: VecRef }
  | { kind: "vecisempty"; ty: "bool"; vec: VecRef };

type Stmt =
  | { kind: "var"; name: string; ty: ScalarType; init: Expr }
  | {
      kind: "varVec";
      name: string;
      init: { kind: "array"; elems: Expr[] } | { kind: "copyState" };
    }
  | { kind: "assign"; target: { kind: "local"; name: string } | { kind: "state"; name: "a" | "b" }; value: Expr }
  | { kind: "mapSet"; key: Expr; value: Expr }
  | { kind: "vecPush"; vec: VecRef; value: Expr }
  | { kind: "vecSet"; vec: VecRef; index: Expr; value: Expr }
  | { kind: "if"; cond: Expr; then: Stmt[]; else: Stmt[] }
  | { kind: "for"; loopVar: string; bound: Expr; body: Stmt[] }
  | { kind: "while"; counter: string; bound: Expr; body: Stmt[] }
  | { kind: "forOf"; binding: string; body: Stmt[] }
  | { kind: "return"; value: Expr }
  | { kind: "break" }
  | { kind: "continue" };

interface ScopeInfo {
  scalars: Map<string, ScalarType>;
  vecs: Set<string>;
  readonly: Set<string>;
}

interface GenCtx {
  rng: () => number;
  nextName: number;
  /** Parameters and locals visible at the current point (for expression generation). */
  scopes: ScopeInfo[];
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Generator {
  private readonly scopes: ScopeInfo[] = [];
  private nextName = 0;

  /** Signed contracts have no Vec state: Vec.get/set take u32 indices and len() returns u32. */
  private get hasVec(): boolean {
    return this.intType === "u32";
  }

  constructor(
    private readonly rng: () => number,
    private readonly intType: FuzzIntType,
  ) {}

  private int(n: number): number {
    return Math.floor(this.rng() * n);
  }

  private pick<T>(items: T[]): T {
    return items[this.int(items.length)] as T;
  }

  private fresh(prefix: string): string {
    const name = `${prefix}${this.nextName}`;
    this.nextName += 1;
    return name;
  }

  private visibleScalars(type: ScalarType): string[] {
    const names: string[] = [];
    for (const scope of this.scopes) {
      for (const [name, scalarType] of scope.scalars) {
        if (scalarType === type) names.push(name);
      }
    }
    return names;
  }

  private visibleVecs(): string[] {
    const names: string[] = [];
    for (const scope of this.scopes) for (const name of scope.vecs) names.push(name);
    return names;
  }

  private nonConstExpr(): Expr {
    const choices: Expr[] = [
      { kind: "arg", ty: this.intType, name: this.pick(["x", "y", "z"]) },
      { kind: "state", ty: this.intType, name: this.pick(["a", "b"]) },
    ];
    const locals = this.visibleScalars(this.intType);
    if (locals.length > 0 && this.rng() < 0.5) {
      choices.push({ kind: "local", ty: this.intType, name: this.pick(locals) });
    }
    return this.pick(choices);
  }

  private isConstExpr(expr: Expr): boolean {
    if (expr.kind === "num" || expr.kind === "bool") return true;
    if (expr.kind === "bin" && ["+", "-", "*", "/", "%", "<", "<=", ">", ">=", "==", "!="].includes(expr.op)) {
      return this.isConstExpr(expr.left) && this.isConstExpr(expr.right);
    }
    return false;
  }

  private safeExpr(): Expr {
    const choices: Expr[] = [
      { kind: "num", ty: this.intType, value: this.int(10) },
      { kind: "arg", ty: this.intType, name: this.pick(["x", "y", "z"]) },
      { kind: "state", ty: this.intType, name: this.pick(["a", "b"]) },
    ];
    const locals = this.visibleScalars(this.intType);
    if (locals.length > 0 && this.rng() < 0.5) {
      choices.push({ kind: "local", ty: this.intType, name: this.pick(locals) });
    }
    return this.pick(choices);
  }

  /**
   * A `??` fallback. Plain leaves keep `unwrap_or`; the others (subtraction that can underflow,
   * division that can hit zero, a state read) must only run when the value is missing, so the
   * emitter uses a lazy match — and the reference model skips them too.
   */
  private fallbackExpr(): Expr {
    if (this.rng() < 0.55) return this.safeExpr();
    const coin = this.rng();
    // At least one operand is non-constant: a literal-only expression would be typed i128 by the
    // subset (no expected type) instead of the contract's integer type.
    const operand = (): Expr => {
      const candidate = this.safeExpr();
      return this.isConstExpr(candidate) ? this.nonConstExpr() : candidate;
    };
    if (coin < 0.4) {
      return { kind: "bin", ty: this.intType, op: "-", left: operand(), right: operand() };
    }
    if (coin < 0.7) {
      // Never a literal-zero divisor: rustc folds constant divisions before runtime checks.
      const denom: Expr =
        this.rng() < 0.5
          ? this.nonConstExpr()
          : { kind: "num", ty: this.intType, value: 1 + this.int(9) };
      return { kind: "bin", ty: this.intType, op: "/", left: operand(), right: denom };
    }
    return { kind: "state", ty: this.intType, name: this.pick(["a", "b"]) };
  }

  /** Denominator built from arguments/literals: never a compile-time-proven zero. */
  private denomExpr(_depth: number): Expr {
    const arg = (): Expr => ({ kind: "arg", ty: this.intType, name: this.pick(["x", "y", "z"]) });
    const choices: Expr[] = [
      { kind: "num", ty: this.intType, value: 1 + this.int(9) },
      arg(),
      { kind: "bin", ty: this.intType, op: "%", left: arg(), right: { kind: "num", ty: this.intType, value: 2 + this.int(3) } },
      { kind: "bin", ty: this.intType, op: "-", left: arg(), right: arg() },
      { kind: "bin", ty: this.intType, op: "-", left: arg(), right: arg() },
    ];
    return this.pick(choices);
  }

  private boundExpr(): Expr {
    // Small invariant loop bound in u32 (the loop counter type): a literal, or `arg % 5` for u32
    // contracts (never traps, at most 4 iterations).
    const coin = this.rng();
    if (this.intType === "u32" && coin >= 0.5) {
      return {
        kind: "bin",
        ty: "u32",
        op: "%",
        left: { kind: "arg", ty: "u32", name: this.pick(["x", "y", "z"]) },
        right: { kind: "num", ty: "u32", value: 5 },
      };
    }
    return { kind: "num", ty: "u32", value: 1 + this.int(4) };
  }

  private vecRef(): VecRef {
    const locals = this.visibleVecs();
    if (locals.length > 0 && this.rng() < 0.45) {
      return { kind: "local", name: this.pick(locals) };
    }
    return { kind: "state" };
  }

  expr(depth: number, type: ScalarType): Expr {
    if (type === "bool") return this.boolExpr(depth);
    return this.intExpr(depth);
  }

  private boolExpr(depth: number): Expr {
    if (depth <= 0 || this.rng() < 0.25) {
      const locals = this.visibleScalars("bool");
      if (locals.length > 0 && this.rng() < 0.5) {
        return { kind: "local", ty: "bool", name: this.pick(locals) };
      }
      if (this.hasVec && this.rng() < 0.3) return { kind: "vecisempty", ty: "bool", vec: this.vecRef() };
      return { kind: "bool", ty: "bool", value: this.rng() < 0.5 };
    }
    const roll = this.rng();
    if (roll < 0.55) {
      const cmp = this.pick(["<", "<=", ">", ">=", "==", "!="]);
      return {
        kind: "bin",
        ty: "bool",
        op: cmp,
        left: this.intExpr(depth - 1),
        right: this.intExpr(depth - 1),
      };
    }
    if (roll < 0.67) return { kind: "not", ty: "bool", operand: this.boolExpr(depth - 1) };
    if (roll < 0.82) {
      const op = this.pick(["&&", "||"]);
      return { kind: "bin", ty: "bool", op, left: this.boolExpr(depth - 1), right: this.boolExpr(depth - 1) };
    }
    if (this.hasVec && this.rng() < 0.5) return { kind: "vecisempty", ty: "bool", vec: this.vecRef() };
    return { kind: "maphas", ty: "bool", key: this.intExpr(depth - 1) };
  }

  private intExpr(depth: number): Expr {
    if (depth <= 0 || this.rng() < 0.32) {
      if (this.rng() < 0.45) return this.safeExpr();
      return { kind: "num", ty: this.intType, value: this.int(12) };
    }
    const roll = this.rng();
    if (roll < 0.45) {
      const op = this.pick(["+", "-", "*", "/", "%"]);
      const left = this.intExpr(depth - 1);
      let right = op === "/" || op === "%" ? this.denomExpr(depth - 1) : this.intExpr(depth - 1);
      if (this.isConstExpr(left) && this.isConstExpr(right)) {
        // Keep arithmetic non-constant: Rust denies compile-time overflow/underflow.
        right = this.nonConstExpr();
      }
      return { kind: "bin", ty: this.intType, op, left, right };
    }
    if (roll < 0.6) {
      return {
        kind: "mapget",
        ty: this.intType,
        key: this.intExpr(depth - 1),
        fallback: this.fallbackExpr(),
      };
    }
    if (this.hasVec && roll < 0.78) {
      return {
        kind: "vecget",
        ty: this.intType,
        vec: this.vecRef(),
        index: this.intExpr(depth - 1),
        fallback: this.fallbackExpr(),
      };
    }
    if (this.hasVec && roll < 0.88) return { kind: "veclen", ty: this.intType, vec: this.vecRef() };
    // Fall back to a binary arithmetic expression.
    const op = this.pick(["+", "-", "*"]);
    const left = this.intExpr(depth - 1);
    let right = this.intExpr(depth - 1);
    if (this.isConstExpr(left) && this.isConstExpr(right)) right = this.nonConstExpr();
    return { kind: "bin", ty: this.intType, op, left, right };
  }

  private assignable(scope: ScopeInfo, type: ScalarType): string | undefined {
    const names = [...scope.scalars.entries()]
      .filter(([name, t]) => t === type && !scope.readonly.has(name))
      .map(([name]) => name);
    if (names.length === 0) return undefined;
    return this.pick(names);
  }

  block(
    depth: number,
    loopDepth: number,
    opts: { maxStmts: number; allowContinue: boolean; allowEarlyReturn: boolean; scope: ScopeInfo },
  ): Stmt[] {
    const scope = opts.scope;
    this.scopes.push(scope);
    const stmts: Stmt[] = [];
    const count = 1 + this.int(opts.maxStmts);
    for (let index = 0; index < count; index += 1) {
      const roll = this.rng();
      if (roll < 0.16) {
        const ty: ScalarType = this.rng() < 0.7 ? this.intType : "bool";
        const name = this.fresh("v");
        const init = this.expr(Math.min(depth, 2), ty);
        scope.scalars.set(name, ty);
        stmts.push({ kind: "var", name, ty, init });
      } else if (roll < 0.23 && depth > 0 && this.hasVec) {
        const name = this.fresh("w");
        if (this.rng() < 0.45) {
          scope.vecs.add(name);
          stmts.push({ kind: "varVec", name, init: { kind: "copyState" } });
        } else {
          const elems = Array.from({ length: 1 + this.int(3) }, () => this.intExpr(1));
          scope.vecs.add(name);
          stmts.push({ kind: "varVec", name, init: { kind: "array", elems } });
        }
      } else if (roll < 0.35) {
        const localU32 = this.assignable(this.scopes[this.scopes.length - 1] as ScopeInfo, this.intType);
        const localBool = this.assignable(this.scopes[this.scopes.length - 1] as ScopeInfo, "bool");
        const candidates: Stmt[] = [
          { kind: "assign", target: { kind: "state", name: this.pick(["a", "b"]) }, value: this.intExpr(2) },
          { kind: "mapSet", key: this.intExpr(1), value: this.intExpr(2) },
        ];
        if (this.hasVec) {
          candidates.push(
            { kind: "vecPush", vec: this.vecRef(), value: this.intExpr(2) },
            { kind: "vecSet", vec: this.vecRef(), index: this.intExpr(1), value: this.intExpr(2) },
          );
        }
        if (localU32) {
          candidates.push({ kind: "assign", target: { kind: "local", name: localU32 }, value: this.intExpr(2) });
        }
        if (localBool) {
          candidates.push({ kind: "assign", target: { kind: "local", name: localBool }, value: this.boolExpr(2) });
        }
        stmts.push(this.pick(candidates));
      } else if (roll < 0.57 && depth > 0) {
        const shared = this.fresh("q");
        const thenScope: ScopeInfo = {
          scalars: new Map(scope.scalars),
          vecs: new Set(scope.vecs),
          readonly: new Set(scope.readonly),
        };
        const elseScope: ScopeInfo = {
          scalars: new Map(scope.scalars),
          vecs: new Set(scope.vecs),
          readonly: new Set(scope.readonly),
        };
        const reuse = this.rng() < 0.5;
        const thenStmts: Stmt[] = [];
        const elseStmts: Stmt[] = [];
        if (reuse) {
          // Same TypeScript local name in sibling branches (R4): must compile as q/q_2.
          const thenInit = this.intExpr(1);
          const elseInit = this.intExpr(1);
          thenScope.scalars.set(shared, this.intType);
          elseScope.scalars.set(shared, this.intType);
          thenStmts.push({ kind: "var", name: shared, ty: this.intType, init: thenInit });
          elseStmts.push({ kind: "var", name: shared, ty: this.intType, init: elseInit });
        }
        thenStmts.push(
          ...this.block(depth - 1, loopDepth, {
            maxStmts: 2,
            allowContinue: opts.allowContinue,
            allowEarlyReturn: opts.allowEarlyReturn,
            scope: thenScope,
          }),
        );
        if (this.rng() < 0.75) {
          elseStmts.push(
            ...this.block(depth - 1, loopDepth, {
              maxStmts: 2,
              allowContinue: opts.allowContinue,
              allowEarlyReturn: opts.allowEarlyReturn,
              scope: elseScope,
            }),
          );
        }
        stmts.push({ kind: "if", cond: this.boolExpr(2), then: thenStmts, else: elseStmts });
      } else if (roll < 0.7 && depth > 0 && loopDepth < 2) {
        const loopVar = this.fresh("i");
        const bodyScope: ScopeInfo = {
          scalars: new Map(scope.scalars),
          vecs: new Set(scope.vecs),
          readonly: new Set(scope.readonly),
        };
        bodyScope.scalars.set(loopVar, "u32");
        bodyScope.readonly.add(loopVar);
        stmts.push({
          kind: "for",
          loopVar,
          bound: this.boundExpr(),
          body: this.block(depth - 1, loopDepth + 1, {
            maxStmts: 3,
            allowContinue: true,
            allowEarlyReturn: opts.allowEarlyReturn,
            scope: bodyScope,
          }),
        });
      } else if (roll < 0.8 && depth > 0 && loopDepth < 2) {
        const counter = this.fresh("w");
        scope.scalars.set(counter, "u32");
        scope.readonly.add(counter);
        const bodyScope: ScopeInfo = {
          scalars: new Map(scope.scalars),
          vecs: new Set(scope.vecs),
          readonly: new Set(scope.readonly),
        };
        bodyScope.scalars.set(counter, "u32");
        bodyScope.readonly.add(counter);
        stmts.push({
          kind: "while",
          counter,
          bound: this.boundExpr(),
          body: this.block(depth - 1, loopDepth + 1, {
            maxStmts: 2,
            allowContinue: false,
            allowEarlyReturn: opts.allowEarlyReturn,
            scope: bodyScope,
          }),
        });
      } else if (roll < 0.9 && depth > 0 && loopDepth < 2 && this.hasVec) {
        const binding = this.fresh("e");
        const bodyScope: ScopeInfo = {
          scalars: new Map(scope.scalars),
          vecs: new Set(scope.vecs),
          readonly: new Set(scope.readonly),
        };
        bodyScope.scalars.set(binding, "u32");
        bodyScope.readonly.add(binding);
        stmts.push({
          kind: "forOf",
          binding,
          body: this.block(depth - 1, loopDepth + 1, {
            maxStmts: 3,
            allowContinue: true,
            allowEarlyReturn: opts.allowEarlyReturn,
            scope: bodyScope,
          }),
        });
      } else if (roll < 0.95 && opts.allowEarlyReturn && depth > 0) {
        stmts.push({ kind: "return", value: this.intExpr(2) });
      } else if (loopDepth > 0 && this.rng() < 0.35) {
        if (opts.allowContinue && this.rng() < 0.5) stmts.push({ kind: "continue" });
        else stmts.push({ kind: "break" });
      } else {
        const name = this.fresh("v");
        const init = this.intExpr(2);
        scope.scalars.set(name, this.intType);
        stmts.push({ kind: "var", name, ty: this.intType, init });
      }
    }
    this.scopes.pop();
    return stmts;
  }

  functionBody(): Stmt[] {
    const bodyScope: ScopeInfo = { scalars: new Map(), vecs: new Set(), readonly: new Set() };
    const body = this.block(2, 0, {
      maxStmts: 4,
      allowContinue: false,
      allowEarlyReturn: false,
      scope: bodyScope,
    });
    body.push({ kind: "return", value: this.intExpr(2) });
    return body;
  }
}

// ---------- renderer ----------

/** Integer literal in the contract's type: plain for u32, bigint (`5n`) for i64/i128. */
function intLiteral(value: number, intType: FuzzIntType): string {
  return intType === "u32" ? String(value) : `${value}n`;
}

function renderExpr(expr: Expr, intType: FuzzIntType): string {
  switch (expr.kind) {
    case "num":
      return intLiteral(expr.value, expr.ty);
    case "bool":
      return expr.value ? "true" : "false";
    case "arg":
    case "local":
      return expr.name;
    case "state":
      return `this.${expr.name}`;
    case "bin":
      return `(${renderExpr(expr.left, intType)} ${expr.op} ${renderExpr(expr.right, intType)})`;
    case "not":
      return `(!${renderExpr(expr.operand, intType)})`;
    case "mapget":
      return `(this.m.get(${renderExpr(expr.key, intType)}) ?? ${renderExpr(expr.fallback, intType)})`;
    case "maphas":
      return `this.m.has(${renderExpr(expr.key, intType)})`;
    case "vecget":
      return `(${expr.vec.kind === "state" ? "this.list" : expr.vec.name}.get(${renderExpr(expr.index, intType)}) ?? ${renderExpr(expr.fallback, intType)})`;
    case "veclen":
      return `${expr.vec.kind === "state" ? "this.list" : expr.vec.name}.len()`;
    case "vecisempty":
      return `${expr.vec.kind === "state" ? "this.list" : expr.vec.name}.isEmpty()`;
  }
}

function renderVecRef(vec: VecRef): string {
  return vec.kind === "state" ? "this.list" : vec.name;
}

function renderBlock(stmts: Stmt[], indent: number, intType: FuzzIntType): string {
  const pad = "  ".repeat(indent);
  const zero = "0";
  const one = "1";
  return stmts
    .map((stmt) => {
      switch (stmt.kind) {
        case "var":
          return `${pad}let ${stmt.name}: ${stmt.ty} = ${renderExpr(stmt.init, intType)};`;
        case "varVec": {
          const init =
            stmt.init.kind === "copyState"
              ? "this.list"
              : `[${stmt.init.elems.map((elem) => renderExpr(elem, intType)).join(", ")}]`;
          return `${pad}let ${stmt.name}: Vec<${intType}> = ${init};`;
        }
        case "assign":
          return `${pad}${stmt.target.kind === "state" ? `this.${stmt.target.name}` : stmt.target.name} = ${renderExpr(stmt.value, intType)};`;
        case "mapSet":
          return `${pad}this.m.set(${renderExpr(stmt.key, intType)}, ${renderExpr(stmt.value, intType)});`;
        case "vecPush":
          return `${pad}${renderVecRef(stmt.vec)}.push(${renderExpr(stmt.value, intType)});`;
        case "vecSet":
          return `${pad}${renderVecRef(stmt.vec)}.set(${renderExpr(stmt.index, intType)}, ${renderExpr(stmt.value, intType)});`;
        case "if": {
          const thenText = renderBlock(stmt.then, indent + 1, intType);
          const elseText = stmt.else.length > 0 ? ` else {\n${renderBlock(stmt.else, indent + 1, intType)}\n${pad}}` : "";
          return `${pad}if (${renderExpr(stmt.cond, intType)}) {\n${thenText}\n${pad}}${elseText}`;
        }
        case "for":
          return `${pad}for (let ${stmt.loopVar}: u32 = ${zero}; ${stmt.loopVar} < ${renderExpr(stmt.bound, intType)}; ${stmt.loopVar} = ${stmt.loopVar} + ${one}) {\n${renderBlock(stmt.body, indent + 1, intType)}\n${pad}}`;
        case "while":
          return `${pad}let ${stmt.counter}: u32 = ${zero};\n${pad}while (${stmt.counter} < ${renderExpr(stmt.bound, intType)}) {\n${renderBlock(stmt.body, indent + 1, intType)}\n${pad}  ${stmt.counter} = ${stmt.counter} + ${one};\n${pad}}`;
        case "forOf":
          return `${pad}for (const ${stmt.binding} of this.list) {\n${renderBlock(stmt.body, indent + 1, intType)}\n${pad}}`;
        case "return":
          return `${pad}return ${renderExpr(stmt.value, intType)};`;
        case "break":
          return `${pad}break;`;
        case "continue":
          return `${pad}continue;`;
      }
    })
    .join("\n");
}

// ---------- reference model ----------

type Val =
  | { t: "int"; v: bigint }
  | { t: "bool"; v: boolean }
  | { t: "vec"; items: bigint[] };

class ReturnSignal {
  constructor(readonly value: bigint) {}
}
class BreakSignal {}
class ContinueSignal {}

interface ModelState {
  intType: FuzzIntType;
  a: bigint;
  b: bigint;
  map: Map<string, bigint>;
  list: bigint[];
  args: { x: bigint; y: bigint; z: bigint };
  scopes: Map<string, Val>[];
  steps: number;
}

/** Value range of each generated integer type. */
export const INT_RANGES: Record<FuzzIntType, { min: bigint; max: bigint }> = {
  u32: { min: 0n, max: 4_294_967_295n },
  i64: { min: -9_223_372_036_854_775_808n, max: 9_223_372_036_854_775_807n },
  i128: {
    min: -170_141_183_460_469_231_731_687_303_715_884_105_728n,
    max: 170_141_183_460_469_231_731_687_303_715_884_105_727n,
  },
};

function checkInt(value: bigint, type: FuzzIntType): bigint {
  const range = INT_RANGES[type];
  if (value < range.min || value > range.max) throw new TrapError(`${type} range`);
  return value;
}

function evalExpr(expr: Expr, st: ModelState): Val {
  st.steps += 1;
  if (st.steps > 100_000) throw new Error("model step budget exceeded");
  switch (expr.kind) {
    case "num":
      return { t: "int", v: BigInt(expr.value) };
    case "bool":
      return { t: "bool", v: expr.value };
    case "arg":
      return { t: "int", v: st.args[expr.name] };
    case "local": {
      for (let index = st.scopes.length - 1; index >= 0; index -= 1) {
        const value = st.scopes[index]?.get(expr.name);
        if (value) return cloneVal(value);
      }
      throw new Error(`unknown local ${expr.name}`);
    }
    case "state":
      return { t: "int", v: st[expr.name] };
    case "bin": {
      if (expr.op === "&&" || expr.op === "||") {
        const left = evalExpr(expr.left, st);
        if (left.t !== "bool") throw new Error("bool op on non-bool");
        if (expr.op === "&&" && !left.v) return { t: "bool", v: false };
        if (expr.op === "||" && left.v) return { t: "bool", v: true };
        const right = evalExpr(expr.right, st);
        if (right.t !== "bool") throw new Error("bool op on non-bool");
        return { t: "bool", v: right.v };
      }
      const left = evalExpr(expr.left, st);
      const right = evalExpr(expr.right, st);
      if (expr.ty === "bool") {
        if (left.t !== "int" || right.t !== "int") throw new Error("comparison on non-int");
        const l = left.v;
        const r = right.v;
        let result: boolean;
        switch (expr.op) {
          case "<":
            result = l < r;
            break;
          case "<=":
            result = l <= r;
            break;
          case ">":
            result = l > r;
            break;
          case ">=":
            result = l >= r;
            break;
          case "==":
            result = l === r;
            break;
          case "!=":
            result = l !== r;
            break;
          default:
            throw new Error(`bad comparison ${expr.op}`);
        }
        return { t: "bool", v: result };
      }
      if (left.t !== "int" || right.t !== "int") throw new Error("arithmetic on non-int");
      const l = left.v;
      const r = right.v;
      switch (expr.op) {
        case "+":
          return { t: "int", v: checkInt(l + r, st.intType) };
        case "-":
          return { t: "int", v: checkInt(l - r, st.intType) };
        case "*":
          return { t: "int", v: checkInt(l * r, st.intType) };
        case "/":
          if (r === 0n) throw new TrapError("div0");
          if (r === -1n && l === INT_RANGES[st.intType].min) throw new TrapError("div overflow");
          return { t: "int", v: checkInt(l / r, st.intType) };
        case "%":
          if (r === 0n) throw new TrapError("mod0");
          if (r === -1n && l === INT_RANGES[st.intType].min) throw new TrapError("mod overflow");
          return { t: "int", v: checkInt(l % r, st.intType) };
        default:
          throw new Error(`bad op ${expr.op}`);
      }
    }
    case "not": {
      const operand = evalExpr(expr.operand, st);
      if (operand.t !== "bool") throw new Error("! on non-bool");
      return { t: "bool", v: !operand.v };
    }
    case "mapget": {
      const key = evalExpr(expr.key, st);
      if (key.t !== "int") throw new Error("map key type");
      const found = st.map.get(key.v.toString());
      if (found !== undefined) return { t: "int", v: found };
      return evalExpr(expr.fallback, st);
    }
    case "maphas": {
      const key = evalExpr(expr.key, st);
      if (key.t !== "int") throw new Error("map key type");
      return { t: "bool", v: st.map.has(key.v.toString()) };
    }
    case "vecget": {
      const index = evalExpr(expr.index, st);
      if (index.t !== "int") throw new Error("vec index");
      const vec = expr.vec.kind === "state" ? { t: "vec" as const, items: st.list } : evalExpr({ kind: "local", ty: st.intType, name: expr.vec.name }, st);
      if (vec.t !== "vec") throw new Error("not a vec");
      const item = vec.items[Number(index.v)];
      if (item !== undefined) return { t: "int", v: item };
      return evalExpr(expr.fallback, st);
    }
    case "vecisempty": {
      const items =
        expr.vec.kind === "state"
          ? st.list
          : (() => {
              const value = evalLocal(expr.vec.name, st);
              if (value.t !== "vec") throw new Error("not a vec");
              return value.items;
            })();
      return { t: "bool", v: items.length === 0 };
    }
    case "veclen": {
      const items =
        expr.vec.kind === "state"
          ? st.list
          : (() => {
              const value = evalLocal(expr.vec.name, st);
              if (value.t !== "vec") throw new Error("not a vec");
              return value.items;
            })();
      return { t: "int", v: BigInt(items.length) };
    }
  }
}

function cloneVal(value: Val): Val {
  return value.t === "vec" ? { t: "vec", items: [...value.items] } : { ...value };
}

function evalLocal(name: string, st: ModelState): Val {
  for (let index = st.scopes.length - 1; index >= 0; index -= 1) {
    const value = st.scopes[index]?.get(name);
    if (value) return cloneVal(value);
  }
  throw new Error(`unknown local ${name}`);
}

function setLocal(name: string, value: Val, st: ModelState): void {
  for (let index = st.scopes.length - 1; index >= 0; index -= 1) {
    if (st.scopes[index]?.has(name)) {
      st.scopes[index]?.set(name, value);
      return;
    }
  }
  throw new Error(`assign to unknown local ${name}`);
}

function execBlock(stmts: Stmt[], st: ModelState): void {
  st.scopes.push(new Map());
  try {
    for (const stmt of stmts) execStmt(stmt, st);
  } finally {
    st.scopes.pop();
  }
}

function execStmt(stmt: Stmt, st: ModelState): void {
  st.steps += 1;
  if (st.steps > 100_000) throw new Error("model step budget exceeded");
  switch (stmt.kind) {
    case "var": {
      const value = evalExpr(stmt.init, st);
      if (value.t !== (stmt.ty === "bool" ? "bool" : "int")) throw new Error("var type mismatch");
      st.scopes[st.scopes.length - 1]?.set(stmt.name, cloneVal(value));
      return;
    }
    case "varVec": {
      const items =
        stmt.init.kind === "copyState"
          ? [...st.list]
          : stmt.init.elems.map((elem) => {
              const value = evalExpr(elem, st);
              if (value.t !== "int") throw new Error("vec elem type");
              return value.v;
            });
      st.scopes[st.scopes.length - 1]?.set(stmt.name, { t: "vec", items });
      return;
    }
    case "assign": {
      const value = evalExpr(stmt.value, st);
      if (value.t !== "int" && value.t !== "bool") throw new Error("assign type");
      if (stmt.target.kind === "state") {
        if (value.t !== "int") throw new Error("state type");
        st[stmt.target.name] = value.v;
      } else {
        setLocal(stmt.target.name, cloneVal(value), st);
      }
      return;
    }
    case "mapSet": {
      const key = evalExpr(stmt.key, st);
      const value = evalExpr(stmt.value, st);
      if (key.t !== "int" || value.t !== "int") throw new Error("map set type");
      st.map.set(key.v.toString(), value.v);
      return;
    }
    case "vecPush": {
      const value = evalExpr(stmt.value, st);
      if (value.t !== "int") throw new Error("push type");
      if (stmt.vec.kind === "state") {
        st.list.push(value.v);
      } else {
        const target = getMutableLocalVec(stmt.vec.name, st);
        target.push(value.v);
      }
      return;
    }
    case "vecSet": {
      const index = evalExpr(stmt.index, st);
      const value = evalExpr(stmt.value, st);
      if (index.t !== "int" || value.t !== "int") throw new Error("vec set type");
      const items = stmt.vec.kind === "state" ? st.list : getMutableLocalVec(stmt.vec.name, st);
      const idx = Number(index.v);
      if (idx >= items.length) throw new TrapError("vec set out of range");
      items[idx] = value.v;
      return;
    }
    case "if": {
      const cond = evalExpr(stmt.cond, st);
      if (cond.t !== "bool") throw new Error("if cond type");
      if (cond.v) execBlock(stmt.then, st);
      else execBlock(stmt.else, st);
      return;
    }
    case "for": {
      st.scopes.push(new Map([[stmt.loopVar, { t: "int", v: 0n }]]));
      try {
        for (;;) {
          const current = evalLocal(stmt.loopVar, st);
          const bound = evalExpr(stmt.bound, st);
          if (current.t !== "int" || bound.t !== "int") throw new Error("for types");
          if (!(current.v < bound.v)) break;
          let signal: "normal" | "break" | "continue" = "normal";
          try {
            execBlock(stmt.body, st);
          } catch (error) {
            if (error instanceof BreakSignal) signal = "break";
            else if (error instanceof ContinueSignal) signal = "continue";
            else throw error;
          }
          if (signal === "break") break;
          const next = evalLocal(stmt.loopVar, st);
          if (next.t !== "int") throw new Error("loop var");
          setLocal(stmt.loopVar, { t: "int", v: checkInt(next.v + 1n, st.intType) }, st);
        }
      } finally {
        st.scopes.pop();
      }
      return;
    }
    case "while": {
      // The renderer declares the counter in the surrounding scope and increments it after the
      // body; emulate that exactly (continue is not generated inside while).
      st.scopes[st.scopes.length - 1]?.set(stmt.counter, { t: "int", v: 0n });
      for (;;) {
        const current = evalLocal(stmt.counter, st);
        const bound = evalExpr(stmt.bound, st);
        if (current.t !== "int" || bound.t !== "int") throw new Error("while types");
        if (!(current.v < bound.v)) break;
        try {
          execBlock(stmt.body, st);
        } catch (error) {
          if (error instanceof BreakSignal) break;
          if (error instanceof ContinueSignal) throw new Error("continue in while fixture");
          throw error;
        }
        const next = evalLocal(stmt.counter, st);
        if (next.t !== "int") throw new Error("while counter");
        setLocal(stmt.counter, { t: "int", v: checkInt(next.v + 1n, st.intType) }, st);
      }
      return;
    }
    case "forOf": {
      const snapshot = [...st.list];
      for (const item of snapshot) {
        st.scopes.push(new Map([[stmt.binding, { t: "int", v: item }]]));
        try {
          execBlock(stmt.body, st);
        } catch (error) {
          if (error instanceof BreakSignal) break;
          if (error instanceof ContinueSignal) continue;
          throw error;
        } finally {
          st.scopes.pop();
        }
      }
      return;
    }
    case "return": {
      const value = evalExpr(stmt.value, st);
      if (value.t !== "int") throw new Error("return type");
      throw new ReturnSignal(value.v);
    }
    case "break":
      throw new BreakSignal();
    case "continue":
      throw new ContinueSignal();
  }
}

function getMutableLocalVec(name: string, st: ModelState): bigint[] {
  for (let index = st.scopes.length - 1; index >= 0; index -= 1) {
    const value = st.scopes[index]?.get(name);
    if (value) {
      if (value.t !== "vec") throw new Error("not a vec local");
      return value.items;
    }
  }
  throw new Error(`unknown local vec ${name}`);
}

function runModel(
  body: Stmt[],
  initial: { a: number; b: number; list: number[] },
  args: [number, number, number],
  intType: FuzzIntType,
): FuzzCase["outcome"] {
  const st: ModelState = {
    intType,
    a: BigInt(initial.a),
    b: BigInt(initial.b),
    map: new Map(),
    list: [...initial.list.map((value) => BigInt(value))],
    args: { x: BigInt(args[0]), y: BigInt(args[1]), z: BigInt(args[2]) },
    scopes: [new Map()],
    steps: 0,
  };
  try {
    execBlock(body, st);
    throw new Error("function did not return");
  } catch (error) {
    if (error instanceof ReturnSignal) return { kind: "value", value: Number(error.value), valueType: intType };
    if (error instanceof TrapError) return { kind: "trap" };
    throw error;
  }
}

const INT_KINDS: FuzzIntType[] = ["u32", "i64", "i128"];

/** Lowest generated argument value: signed types also get negative inputs. */
function argFloor(intType: FuzzIntType): number {
  return intType === "u32" ? 0 : -3;
}

function intContract(
  rng: () => number,
  name: string,
  intType: FuzzIntType,
  functionsPerContract: number,
): FuzzContract {
  const floor = argFloor(intType);
  const pick = (span: number): number => floor + Math.floor(rng() * span);
  const initial = {
    a: pick(10),
    b: pick(10),
    list: Array.from({ length: 1 + Math.floor(rng() * 4) }, () => pick(10)),
  };
  const functions: FuzzFunction[] = [];
  const parts: string[] = [
    `@contract`,
    `export class ${name} {`,
    `  @instance a: ${intType};`,
    `  @instance b: ${intType};`,
    `  @persistent m: Map<${intType}, ${intType}>;`,
    ...(intType === "u32" ? [`  @persistent list: Vec<${intType}>;`] : []),
    ``,
    `  @constructor`,
    `  init(): void {`,
    `    this.a = ${intLiteral(initial.a, intType)};`,
    `    this.b = ${intLiteral(initial.b, intType)};`,
    ...(intType === "u32"
      ? [`    this.list = [${initial.list.map((value) => intLiteral(value, intType)).join(", ")}];`]
      : []),
    `  }`,
  ];
  for (let f = 0; f < functionsPerContract; f += 1) {
    const functionName = `f${f}`;
    const generator = new Generator(rng, intType);
    const body = generator.functionBody();
    parts.push("");
    parts.push(`  @public`);
    parts.push(`  ${functionName}(x: ${intType}, y: ${intType}, z: ${intType}): ${intType} {`);
    parts.push(renderBlock(body, 2, intType));
    parts.push(`  }`);
    const cases: FuzzCase[] = [];
    for (let k = 0; k < 3; k += 1) {
      const args: [number, number, number] = [pick(8), pick(8), pick(8)];
      const outcome = runModel(body, initial, args, intType);
      cases.push({ args, outcome });
    }
    functions.push({ name: functionName, cases });
  }
  parts.push("}");
  return { name, kind: "int", intType, source: `${parts.join("\n")}\n`, functions, initial };
}

/**
 * Generates deterministic random contracts and the expected outcome of every call. Contract kinds
 * rotate u32 / i64 / i128 / Address so any corpus of four or more contracts covers every kind.
 */
export function generateDifferentialCorpus(
  seed = 20261226,
  contractCount = 8,
  functionsPerContract = 30,
): FuzzCorpus {
  const rng = mulberry32(seed);
  const contracts: FuzzContract[] = [];
  const kinds: Record<string, number> = {};
  let totalFunctions = 0;
  let totalCases = 0;
  let totalTraps = 0;
  for (let c = 0; c < contractCount; c += 1) {
    const slot = c % 4;
    const contract =
      slot === 3
        ? generateAddressContract(rng, `Addr${c}`, functionsPerContract)
        : intContract(rng, `Fuzz${c}`, INT_KINDS[slot] as FuzzIntType, functionsPerContract);
    contracts.push(contract);
    kinds[contract.kind === "address" ? "address" : (contract.intType as string)] =
      (kinds[contract.kind === "address" ? "address" : (contract.intType as string)] ?? 0) + 1;
    for (const fn of contract.functions) {
      totalFunctions += 1;
      for (const testCase of fn.cases) {
        totalCases += 1;
        if (testCase.outcome.kind === "trap") totalTraps += 1;
      }
    }
  }
  return {
    contracts,
    stats: { functions: totalFunctions, cases: totalCases, traps: totalTraps, contracts: contracts.length, kinds },
  };
}

/** Renders the Rust test module that replays every predicted case on the Soroban host. */
export function renderDifferentialHarness(contract: FuzzContract): string {
  const address = contract.kind === "address";
  const lines = [
    "// @generated by scripts/differential-fuzz.mjs — do not edit",
    "#![cfg(test)]",
    "extern crate std;",
    "",
    `use crate::{${contract.name}, ${contract.name}Client};`,
    "use soroban_sdk::testutils::Address as _;",
    "",
    "#[test]",
    "fn differential_host_matches_model() {",
  ];
  for (const fn of contract.functions) {
    for (const testCase of fn.cases) {
      const [first, second, third] = testCase.args;
      const label = `${contract.name}.${fn.name}(${testCase.args.join(",")})`;
      lines.push("    {");
      lines.push("        let env = soroban_sdk::Env::default();");
      if (address) {
        // No mock_all_auths(): requireAuth() must abort on the host exactly where the model says so.
        lines.push("        let a0 = soroban_sdk::Address::generate(&env);");
        lines.push("        let a1 = soroban_sdk::Address::generate(&env);");
        lines.push("        let a2 = soroban_sdk::Address::generate(&env);");
        lines.push(`        let contract_id = env.register(${contract.name}, (a0.clone(),));`);
        lines.push(`        let client = ${contract.name}Client::new(&env, &contract_id);`);
        lines.push(
          `        let result = client.try_${fn.name}(&${addressArg(first)}, &${addressArg(second)}, &${third}u32);`,
        );
      } else {
        lines.push("        env.mock_all_auths();");
        lines.push(`        let contract_id = env.register(${contract.name}, ());`);
        lines.push(`        let client = ${contract.name}Client::new(&env, &contract_id);`);
        const suffix = contract.intType ?? "u32";
        lines.push(
          `        let result = client.try_${fn.name}(&${first}${suffix}, &${second}${suffix}, &${third}${suffix});`,
        );
      }
      if (testCase.outcome.kind === "value") {
        const expected = expectedValue(testCase.outcome.value, testCase.outcome.valueType);
        lines.push("        match result {");
        lines.push(`            Ok(Ok(value)) => assert_eq!(value, ${expected}, "${label}"),`);
        lines.push(`            other => panic!("${label}: expected ${expected}, got {:?}", other),`);
        lines.push("        }");
      } else {
        lines.push(`        assert!(result.is_err(), "${label}: expected a host trap, got {:?}", result);`);
      }
      lines.push("    }");
    }
  }
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

/** Rust expression for an address id argument (0-2 generated accounts, 3 the contract). */
function addressArg(id: number): string {
  return id === 3 ? "contract_id.clone()" : `a${id}.clone()`;
}

function expectedValue(value: number, valueType: FuzzValueType): string {
  if (valueType === "bool") return value === 1 ? "true" : "false";
  if (valueType === "address") return value === 3 ? "contract_id.clone()" : `a${value}.clone()`;
  if (valueType === "i64" || valueType === "i128") return `${value}${valueType}`;
  return `${value}u32`;
}
