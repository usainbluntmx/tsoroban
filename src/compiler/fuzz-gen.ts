// Deterministic differential fuzzer for the TypeScript subset: generates random contracts with
// integer arithmetic, lists, maps, loops, break/continue and repeated local names, renders them
// as valid tsoroban TypeScript, and evaluates the same AST with a JavaScript reference model.
// scripts/differential-fuzz.mjs compiles the contracts and compares host results with this model.

const U32_MAX = 4_294_967_295n;

export class TrapError extends Error {}

export interface FuzzCase {
  args: [number, number, number];
  outcome: { kind: "value"; value: number } | { kind: "trap" };
}

export interface FuzzFunction {
  name: string;
  cases: FuzzCase[];
}

export interface FuzzContract {
  name: string;
  source: string;
  functions: FuzzFunction[];
  initial: { a: number; b: number; list: number[] };
}

export interface FuzzCorpus {
  contracts: FuzzContract[];
  stats: { functions: number; cases: number; traps: number };
}

type VecRef = { kind: "state" } | { kind: "local"; name: string };

type ScalarType = "u32" | "bool";

type Expr =
  | { kind: "num"; ty: "u32"; value: number }
  | { kind: "bool"; ty: "bool"; value: boolean }
  | { kind: "arg"; ty: "u32"; name: "x" | "y" | "z" }
  | { kind: "local"; ty: ScalarType; name: string }
  | { kind: "state"; ty: "u32"; name: "a" | "b" }
  | { kind: "bin"; ty: ScalarType; op: string; left: Expr; right: Expr }
  | { kind: "not"; ty: "bool"; operand: Expr }
  | { kind: "mapget"; ty: "u32"; key: Expr; fallback: Expr }
  | { kind: "maphas"; ty: "bool"; key: Expr }
  | { kind: "vecget"; ty: "u32"; vec: VecRef; index: Expr; fallback: Expr }
  | { kind: "veclen"; ty: "u32"; vec: VecRef };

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

function mulberry32(seed: number): () => number {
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

  constructor(private readonly rng: () => number) {}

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
      { kind: "arg", ty: "u32", name: this.pick(["x", "y", "z"]) },
      { kind: "state", ty: "u32", name: this.pick(["a", "b"]) },
    ];
    const locals = this.visibleScalars("u32");
    if (locals.length > 0 && this.rng() < 0.5) {
      choices.push({ kind: "local", ty: "u32", name: this.pick(locals) });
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

  private safeExpr(type: "u32"): Expr {
    const choices: Expr[] = [
      { kind: "num", ty: "u32", value: this.int(10) },
      { kind: "arg", ty: "u32", name: this.pick(["x", "y", "z"]) },
      { kind: "state", ty: "u32", name: this.pick(["a", "b"]) },
    ];
    const locals = this.visibleScalars("u32");
    if (locals.length > 0 && this.rng() < 0.5) {
      choices.push({ kind: "local", ty: "u32", name: this.pick(locals) });
    }
    return this.pick(choices);
  }

  /** Denominator built from arguments/literals: never a compile-time-proven zero. */
  private denomExpr(_depth: number): Expr {
    const arg = (): Expr => ({ kind: "arg", ty: "u32", name: this.pick(["x", "y", "z"]) });
    const choices: Expr[] = [
      { kind: "num", ty: "u32", value: 1 + this.int(9) },
      arg(),
      { kind: "bin", ty: "u32", op: "%", left: arg(), right: { kind: "num", ty: "u32", value: 2 + this.int(3) } },
      { kind: "bin", ty: "u32", op: "-", left: arg(), right: arg() },
      { kind: "bin", ty: "u32", op: "-", left: arg(), right: arg() },
    ];
    return this.pick(choices);
  }

  private boundExpr(): Expr {
    // Small invariant loop bound: a literal or `arg % 5` (never traps, at most 4 iterations).
    if (this.rng() < 0.5) return { kind: "num", ty: "u32", value: 1 + this.int(4) };
    return {
      kind: "bin",
      ty: "u32",
      op: "%",
      left: { kind: "arg", ty: "u32", name: this.pick(["x", "y", "z"]) },
      right: { kind: "num", ty: "u32", value: 5 },
    };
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
    return this.u32Expr(depth);
  }

  private boolExpr(depth: number): Expr {
    if (depth <= 0 || this.rng() < 0.25) {
      const locals = this.visibleScalars("bool");
      if (locals.length > 0 && this.rng() < 0.5) {
        return { kind: "local", ty: "bool", name: this.pick(locals) };
      }
      return { kind: "bool", ty: "bool", value: this.rng() < 0.5 };
    }
    const roll = this.rng();
    if (roll < 0.55) {
      const cmp = this.pick(["<", "<=", ">", ">=", "==", "!="]);
      return {
        kind: "bin",
        ty: "bool",
        op: cmp,
        left: this.u32Expr(depth - 1),
        right: this.u32Expr(depth - 1),
      };
    }
    if (roll < 0.67) return { kind: "not", ty: "bool", operand: this.boolExpr(depth - 1) };
    if (roll < 0.82) {
      const op = this.pick(["&&", "||"]);
      return { kind: "bin", ty: "bool", op, left: this.boolExpr(depth - 1), right: this.boolExpr(depth - 1) };
    }
    return { kind: "maphas", ty: "bool", key: this.u32Expr(depth - 1) };
  }

  private u32Expr(depth: number): Expr {
    if (depth <= 0 || this.rng() < 0.32) {
      if (this.rng() < 0.45) return this.safeExpr("u32");
      return { kind: "num", ty: "u32", value: this.int(12) };
    }
    const roll = this.rng();
    if (roll < 0.45) {
      const op = this.pick(["+", "-", "*", "/", "%"]);
      const left = this.u32Expr(depth - 1);
      let right = op === "/" || op === "%" ? this.denomExpr(depth - 1) : this.u32Expr(depth - 1);
      if (this.isConstExpr(left) && this.isConstExpr(right)) {
        // Keep arithmetic non-constant: Rust denies compile-time overflow/underflow.
        right = this.nonConstExpr();
      }
      return { kind: "bin", ty: "u32", op, left, right };
    }
    if (roll < 0.6) {
      return {
        kind: "mapget",
        ty: "u32",
        key: this.u32Expr(depth - 1),
        fallback: this.safeExpr("u32"),
      };
    }
    if (roll < 0.78) {
      return {
        kind: "vecget",
        ty: "u32",
        vec: this.vecRef(),
        index: this.u32Expr(depth - 1),
        fallback: this.safeExpr("u32"),
      };
    }
    if (roll < 0.88) return { kind: "veclen", ty: "u32", vec: this.vecRef() };
    // Fall back to a binary arithmetic expression.
    const op = this.pick(["+", "-", "*"]);
    const left = this.u32Expr(depth - 1);
    let right = this.u32Expr(depth - 1);
    if (this.isConstExpr(left) && this.isConstExpr(right)) right = this.nonConstExpr();
    return { kind: "bin", ty: "u32", op, left, right };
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
        const ty: ScalarType = this.rng() < 0.7 ? "u32" : "bool";
        const name = this.fresh("v");
        const init = this.expr(Math.min(depth, 2), ty);
        scope.scalars.set(name, ty);
        stmts.push({ kind: "var", name, ty, init });
      } else if (roll < 0.23 && depth > 0) {
        const name = this.fresh("w");
        if (this.rng() < 0.45) {
          scope.vecs.add(name);
          stmts.push({ kind: "varVec", name, init: { kind: "copyState" } });
        } else {
          const elems = Array.from({ length: 1 + this.int(3) }, () => this.u32Expr(1));
          scope.vecs.add(name);
          stmts.push({ kind: "varVec", name, init: { kind: "array", elems } });
        }
      } else if (roll < 0.35) {
        const localU32 = this.assignable(this.scopes[this.scopes.length - 1] as ScopeInfo, "u32");
        const localBool = this.assignable(this.scopes[this.scopes.length - 1] as ScopeInfo, "bool");
        const candidates: Stmt[] = [
          { kind: "assign", target: { kind: "state", name: this.pick(["a", "b"]) }, value: this.u32Expr(2) },
          { kind: "mapSet", key: this.u32Expr(1), value: this.u32Expr(2) },
          { kind: "vecPush", vec: this.vecRef(), value: this.u32Expr(2) },
          { kind: "vecSet", vec: this.vecRef(), index: this.u32Expr(1), value: this.u32Expr(2) },
        ];
        if (localU32) {
          candidates.push({ kind: "assign", target: { kind: "local", name: localU32 }, value: this.u32Expr(2) });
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
          const thenInit = this.u32Expr(1);
          const elseInit = this.u32Expr(1);
          thenScope.scalars.set(shared, "u32");
          elseScope.scalars.set(shared, "u32");
          thenStmts.push({ kind: "var", name: shared, ty: "u32", init: thenInit });
          elseStmts.push({ kind: "var", name: shared, ty: "u32", init: elseInit });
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
      } else if (roll < 0.9 && depth > 0 && loopDepth < 2) {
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
        stmts.push({ kind: "return", value: this.u32Expr(2) });
      } else if (loopDepth > 0 && this.rng() < 0.35) {
        if (opts.allowContinue && this.rng() < 0.5) stmts.push({ kind: "continue" });
        else stmts.push({ kind: "break" });
      } else {
        const name = this.fresh("v");
        const init = this.u32Expr(2);
        scope.scalars.set(name, "u32");
        stmts.push({ kind: "var", name, ty: "u32", init });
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
    body.push({ kind: "return", value: this.u32Expr(2) });
    return body;
  }
}

// ---------- renderer ----------

function renderExpr(expr: Expr): string {
  switch (expr.kind) {
    case "num":
      return String(expr.value);
    case "bool":
      return expr.value ? "true" : "false";
    case "arg":
    case "local":
      return expr.name;
    case "state":
      return `this.${expr.name}`;
    case "bin":
      return `(${renderExpr(expr.left)} ${expr.op} ${renderExpr(expr.right)})`;
    case "not":
      return `(!${renderExpr(expr.operand)})`;
    case "mapget":
      return `(this.m.get(${renderExpr(expr.key)}) ?? ${renderExpr(expr.fallback)})`;
    case "maphas":
      return `this.m.has(${renderExpr(expr.key)})`;
    case "vecget":
      return `(${expr.vec.kind === "state" ? "this.list" : expr.vec.name}.get(${renderExpr(expr.index)}) ?? ${renderExpr(expr.fallback)})`;
    case "veclen":
      return `${expr.vec.kind === "state" ? "this.list" : expr.vec.name}.len()`;
  }
}

function renderVecRef(vec: VecRef): string {
  return vec.kind === "state" ? "this.list" : vec.name;
}

function renderBlock(stmts: Stmt[], indent: number): string {
  const pad = "  ".repeat(indent);
  return stmts
    .map((stmt) => {
      switch (stmt.kind) {
        case "var":
          return `${pad}let ${stmt.name}: ${stmt.ty} = ${renderExpr(stmt.init)};`;
        case "varVec": {
          const init =
            stmt.init.kind === "copyState"
              ? "this.list"
              : `[${stmt.init.elems.map((elem) => renderExpr(elem)).join(", ")}]`;
          return `${pad}let ${stmt.name}: Vec<u32> = ${init};`;
        }
        case "assign":
          return `${pad}${stmt.target.kind === "state" ? `this.${stmt.target.name}` : stmt.target.name} = ${renderExpr(stmt.value)};`;
        case "mapSet":
          return `${pad}this.m.set(${renderExpr(stmt.key)}, ${renderExpr(stmt.value)});`;
        case "vecPush":
          return `${pad}${renderVecRef(stmt.vec)}.push(${renderExpr(stmt.value)});`;
        case "vecSet":
          return `${pad}${renderVecRef(stmt.vec)}.set(${renderExpr(stmt.index)}, ${renderExpr(stmt.value)});`;
        case "if": {
          const thenText = renderBlock(stmt.then, indent + 1);
          const elseText = stmt.else.length > 0 ? ` else {\n${renderBlock(stmt.else, indent + 1)}\n${pad}}` : "";
          return `${pad}if (${renderExpr(stmt.cond)}) {\n${thenText}\n${pad}}${elseText}`;
        }
        case "for":
          return `${pad}for (let ${stmt.loopVar}: u32 = 0; ${stmt.loopVar} < ${renderExpr(stmt.bound)}; ${stmt.loopVar} = ${stmt.loopVar} + 1) {\n${renderBlock(stmt.body, indent + 1)}\n${pad}}`;
        case "while":
          return `${pad}let ${stmt.counter}: u32 = 0;\n${pad}while (${stmt.counter} < ${renderExpr(stmt.bound)}) {\n${renderBlock(stmt.body, indent + 1)}\n${pad}  ${stmt.counter} = ${stmt.counter} + 1;\n${pad}}`;
        case "forOf":
          return `${pad}for (const ${stmt.binding} of this.list) {\n${renderBlock(stmt.body, indent + 1)}\n${pad}}`;
        case "return":
          return `${pad}return ${renderExpr(stmt.value)};`;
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
  | { t: "u32"; v: bigint }
  | { t: "bool"; v: boolean }
  | { t: "vec"; items: bigint[] };

class ReturnSignal {
  constructor(readonly value: bigint) {}
}
class BreakSignal {}
class ContinueSignal {}

interface ModelState {
  a: bigint;
  b: bigint;
  map: Map<string, bigint>;
  list: bigint[];
  args: { x: bigint; y: bigint; z: bigint };
  scopes: Map<string, Val>[];
  steps: number;
}

function u32(value: bigint): bigint {
  if (value < 0n || value > U32_MAX) throw new TrapError("u32 range");
  return value;
}

function evalExpr(expr: Expr, st: ModelState): Val {
  st.steps += 1;
  if (st.steps > 100_000) throw new Error("model step budget exceeded");
  switch (expr.kind) {
    case "num":
      return { t: "u32", v: BigInt(expr.value) };
    case "bool":
      return { t: "bool", v: expr.value };
    case "arg":
      return { t: "u32", v: st.args[expr.name] };
    case "local": {
      for (let index = st.scopes.length - 1; index >= 0; index -= 1) {
        const value = st.scopes[index]?.get(expr.name);
        if (value) return cloneVal(value);
      }
      throw new Error(`unknown local ${expr.name}`);
    }
    case "state":
      return { t: "u32", v: st[expr.name] };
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
        if (left.t !== "u32" || right.t !== "u32") throw new Error("comparison on non-u32");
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
      if (left.t !== "u32" || right.t !== "u32") throw new Error("arithmetic on non-u32");
      const l = left.v;
      const r = right.v;
      switch (expr.op) {
        case "+":
          return { t: "u32", v: u32(l + r) };
        case "-":
          return { t: "u32", v: u32(l - r) };
        case "*":
          return { t: "u32", v: u32(l * r) };
        case "/":
          if (r === 0n) throw new TrapError("div0");
          return { t: "u32", v: u32(l / r) };
        case "%":
          if (r === 0n) throw new TrapError("mod0");
          return { t: "u32", v: u32(l % r) };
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
      if (key.t !== "u32") throw new Error("map key type");
      const found = st.map.get(key.v.toString());
      if (found !== undefined) return { t: "u32", v: found };
      return evalExpr(expr.fallback, st);
    }
    case "maphas": {
      const key = evalExpr(expr.key, st);
      if (key.t !== "u32") throw new Error("map key type");
      return { t: "bool", v: st.map.has(key.v.toString()) };
    }
    case "vecget": {
      const index = evalExpr(expr.index, st);
      if (index.t !== "u32") throw new Error("vec index");
      const vec = expr.vec.kind === "state" ? { t: "vec" as const, items: st.list } : evalExpr({ kind: "local", ty: "u32", name: expr.vec.name }, st);
      if (vec.t !== "vec") throw new Error("not a vec");
      const item = vec.items[Number(index.v)];
      if (item !== undefined) return { t: "u32", v: item };
      return evalExpr(expr.fallback, st);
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
      return { t: "u32", v: BigInt(items.length) };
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
      if (value.t !== stmt.ty) throw new Error("var type mismatch");
      st.scopes[st.scopes.length - 1]?.set(stmt.name, cloneVal(value));
      return;
    }
    case "varVec": {
      const items =
        stmt.init.kind === "copyState"
          ? [...st.list]
          : stmt.init.elems.map((elem) => {
              const value = evalExpr(elem, st);
              if (value.t !== "u32") throw new Error("vec elem type");
              return value.v;
            });
      st.scopes[st.scopes.length - 1]?.set(stmt.name, { t: "vec", items });
      return;
    }
    case "assign": {
      const value = evalExpr(stmt.value, st);
      if (value.t !== "u32" && value.t !== "bool") throw new Error("assign type");
      if (stmt.target.kind === "state") {
        if (value.t !== "u32") throw new Error("state type");
        st[stmt.target.name] = value.v;
      } else {
        setLocal(stmt.target.name, cloneVal(value), st);
      }
      return;
    }
    case "mapSet": {
      const key = evalExpr(stmt.key, st);
      const value = evalExpr(stmt.value, st);
      if (key.t !== "u32" || value.t !== "u32") throw new Error("map set type");
      st.map.set(key.v.toString(), value.v);
      return;
    }
    case "vecPush": {
      const value = evalExpr(stmt.value, st);
      if (value.t !== "u32") throw new Error("push type");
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
      if (index.t !== "u32" || value.t !== "u32") throw new Error("vec set type");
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
      st.scopes.push(new Map([[stmt.loopVar, { t: "u32", v: 0n }]]));
      try {
        for (;;) {
          const current = evalLocal(stmt.loopVar, st);
          const bound = evalExpr(stmt.bound, st);
          if (current.t !== "u32" || bound.t !== "u32") throw new Error("for types");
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
          if (next.t !== "u32") throw new Error("loop var");
          setLocal(stmt.loopVar, { t: "u32", v: u32(next.v + 1n) }, st);
        }
      } finally {
        st.scopes.pop();
      }
      return;
    }
    case "while": {
      // The renderer declares the counter in the surrounding scope and increments it after the
      // body; emulate that exactly (continue is not generated inside while).
      st.scopes[st.scopes.length - 1]?.set(stmt.counter, { t: "u32", v: 0n });
      for (;;) {
        const current = evalLocal(stmt.counter, st);
        const bound = evalExpr(stmt.bound, st);
        if (current.t !== "u32" || bound.t !== "u32") throw new Error("while types");
        if (!(current.v < bound.v)) break;
        try {
          execBlock(stmt.body, st);
        } catch (error) {
          if (error instanceof BreakSignal) break;
          if (error instanceof ContinueSignal) throw new Error("continue in while fixture");
          throw error;
        }
        const next = evalLocal(stmt.counter, st);
        if (next.t !== "u32") throw new Error("while counter");
        setLocal(stmt.counter, { t: "u32", v: u32(next.v + 1n) }, st);
      }
      return;
    }
    case "forOf": {
      const snapshot = [...st.list];
      for (const item of snapshot) {
        st.scopes.push(new Map([[stmt.binding, { t: "u32", v: item }]]));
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
      if (value.t !== "u32") throw new Error("return type");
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
): FuzzCase["outcome"] {
  const st: ModelState = {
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
    if (error instanceof ReturnSignal) return { kind: "value", value: Number(error.value) };
    if (error instanceof TrapError) return { kind: "trap" };
    throw error;
  }
}

/** Generates deterministic random contracts and the expected outcome of every call. */
export function generateDifferentialCorpus(
  seed = 20261226,
  contractCount = 6,
  functionsPerContract = 30,
): FuzzCorpus {
  const rng = mulberry32(seed);
  const contracts: FuzzContract[] = [];
  let totalFunctions = 0;
  let totalCases = 0;
  let totalTraps = 0;
  for (let c = 0; c < contractCount; c += 1) {
    const name = `Fuzz${c}`;
    const initial = {
      a: Math.floor(rng() * 10),
      b: Math.floor(rng() * 10),
      list: Array.from({ length: 1 + Math.floor(rng() * 4) }, () => Math.floor(rng() * 10)),
    };
    const functions: FuzzFunction[] = [];
    const parts: string[] = [
      `@contract`,
      `export class ${name} {`,
      `  @instance a: u32;`,
      `  @instance b: u32;`,
      `  @persistent m: Map<u32, u32>;`,
      `  @persistent list: Vec<u32>;`,
      ``,
      `  @constructor`,
      `  init(): void {`,
      `    this.a = ${initial.a};`,
      `    this.b = ${initial.b};`,
      `    this.list = [${initial.list.join(", ")}];`,
      `  }`,
    ];
    for (let f = 0; f < functionsPerContract; f += 1) {
      const functionName = `f${f}`;
      const generator = new Generator(rng);
      const body = generator.functionBody();
      parts.push("");
      parts.push(`  @public`);
      parts.push(`  ${functionName}(x: u32, y: u32, z: u32): u32 {`);
      parts.push(renderBlock(body, 2));
      parts.push(`  }`);
      const cases: FuzzCase[] = [];
      for (let k = 0; k < 3; k += 1) {
        const args: [number, number, number] = [
          Math.floor(rng() * 8),
          Math.floor(rng() * 8),
          Math.floor(rng() * 8),
        ];
        const outcome = runModel(body, initial, args);
        cases.push({ args, outcome });
        totalCases += 1;
        if (outcome.kind === "trap") totalTraps += 1;
      }
      functions.push({ name: functionName, cases });
      totalFunctions += 1;
    }
    parts.push("}");
    contracts.push({ name, source: `${parts.join("\n")}\n`, functions, initial });
  }
  return { contracts, stats: { functions: totalFunctions, cases: totalCases, traps: totalTraps } };
}
