import pathlib

base = pathlib.Path("/home/usainbluntmx/projects/tsoroban")
p = base / "src/compiler/validate.ts"
s = p.read_text()

start = s.index("interface FlowResult {")
end = s.index("/** R3 heuristic: authorizing a caller-chosen parameter before writing a global scalar. */")
flow = '''type ViolationReason = "before-auth" | "conditional";

interface FlowState {
  authorized: boolean;
  /** Rust local names currently holding contractAddress() on this path. */
  contractLocals: Set<string>;
}

interface FlowFlags {
  effectViolation: boolean;
  ownFundsViolation: boolean;
  ownTransfer: boolean;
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
    effectViolation: false,
    ownFundsViolation: false,
    ownTransfer: false,
    reasons: new Set<ViolationReason>(),
  };
}

function addFlags(target: FlowFlags, ...sources: FlowFlags[]): void {
  for (const source of sources) {
    target.effectViolation = target.effectViolation || source.effectViolation;
    target.ownFundsViolation = target.ownFundsViolation || source.ownFundsViolation;
    target.ownTransfer = target.ownTransfer || source.ownTransfer;
    for (const reason of source.reasons) target.reasons.add(reason);
  }
}

function cloneState(state: FlowState): FlowState {
  return { authorized: state.authorized, contractLocals: new Set(state.contractLocals) };
}

function stateKey(state: FlowState): string {
  return `${state.authorized ? "1" : "0"}|${[...state.contractLocals].sort().join(",")}`;
}

function mergeStates(...groups: FlowState[][]): FlowState[] {
  const seen = new Map<string, FlowState>();
  for (const group of groups) {
    for (const state of group) {
      const key = stateKey(state);
      if (!seen.has(key)) seen.set(key, cloneState(state));
    }
  }
  return [...seen.values()];
}

/** True when the expression performs a state write, moves funds or calls another contract. */
function containsEffect(expr: Expr, ctx: FlowContext): boolean {
  let found = false;
  walkExpr(expr, {
    onExpr: (node) => {
      if (found || node.kind !== "call") return;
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
        if (ctx.clientHandles.has(callee.object.name)) {
          found = true;
        } else if (!LOCAL_SAFE_METHODS.has(callee.name)) {
          found = true;
        }
      }
    },
  });
  return found;
}

function isContractAddressExpr(expr: Expr, state: FlowState): boolean {
  if (expr.kind === "call" && expr.callee.kind === "ident" && expr.callee.name === "contractAddress") {
    return true;
  }
  if (expr.kind === "ident") return state.contractLocals.has(expr.rustName ?? expr.name);
  return false;
}

function containsOwnFundsTransfer(expr: Expr, state: FlowState): boolean {
  let found = false;
  walkExpr(expr, {
    onExpr: (node) => {
      if (found || node.kind !== "call" || node.callee.kind !== "ident" || node.callee.name !== "tokenTransfer") {
        return;
      }
      const source = node.args[1];
      if (source && isContractAddressExpr(source, state)) found = true;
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
    flags.ownTransfer = states.some((state) => containsOwnFundsTransfer(expr, state));
    flags.ownFundsViolation =
      !auth &&
      states.some((state) => !state.authorized && containsOwnFundsTransfer(expr, state));
    if (flags.effectViolation || flags.ownFundsViolation) {
      flags.reasons.add(inBranch ? "conditional" : "before-auth");
    }
  }
  const next = states.map((state) => {
    if (!auth) return cloneState(state);
    const authorized = { authorized: true, contractLocals: new Set(state.contractLocals) };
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
  stmt: Stmt,
  incoming: FlowState[],
  ctx: FlowContext,
  inBranch: boolean,
): FlowResult {
  const flags = emptyFlags();
  let entry = mergeStates(incoming);
  const breaks: FlowState[] = [];
  // Fixed point over loop entries (auth / contractAddress taint can change per iteration).
  for (let iteration = 0; iteration < 32; iteration += 1) {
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
      bodyResult = analyzeBlock(stmt.body, iterable.states, ctx, true);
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
        const tainted = state.contractLocals.has(localName) || isContractAddressExpr(stmt.init, state) || containsOwnFundsAlias(stmt.init, state);
        if (tainted) next.contractLocals.add(localName);
        else next.contractLocals.delete(localName);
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
        flags.ownTransfer = flags.ownTransfer || incoming.some((state) => containsOwnFundsTransfer(stmt.value, state));
        if (flags.effectViolation) flags.reasons.add(inBranch ? "conditional" : "before-auth");
        return { ...flags, fall: value.states, breaks: [], continues: [] };
      }
      const value = applyExprEffects(stmt.value, incoming, ctx, inBranch);
      addFlags(flags, value.flags);
      const targetName = stmt.target.rustName ?? stmt.target.name;
      const fall = value.states.map((state) => {
        const next = cloneState(state);
        const tainted = isContractAddressExpr(stmt.value, state) || containsOwnFundsAlias(stmt.value, state);
        if (tainted) next.contractLocals.add(targetName);
        else next.contractLocals.delete(targetName);
        return next;
      });
      return { ...flags, fall, breaks: [], continues: [] };
    }
    case "return": {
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
      return empty();
    case "if": {
      const test = applyExprEffects(stmt.test, incoming, ctx, inBranch);
      addFlags(flags, test.flags);
      const thenResult = analyzeBlock(stmt.then, test.states, ctx, true);
      addFlags(flags, thenResult);
      const elseResult = stmt.else
        ? analyzeBlock(stmt.else, test.states, ctx, true)
        : { ...emptyFlags(), fall: test.states, breaks: [], continues: [] };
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
        const loop = loopResult(stmt, init.fall, ctx, inBranch);
        addFlags(flags, loop);
        return { ...flags, fall: loop.fall, breaks: [], continues: [] };
      }
      const loop = loopResult(stmt, incoming, ctx, inBranch);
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
        const arm = analyzeBlock(item.body, selector.states, ctx, true);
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
  const result = analyzeBlock(method.body, [{ authorized: false, contractLocals: new Set<string>() }], ctx, false);
  return result;
}

/** Wraps a value expression that copies a contractAddress-holding local (e.g. wrapped calls). */
function containsOwnFundsAlias(expr: Expr, state: FlowState): boolean {
  if (expr.kind === "ident") return state.contractLocals.has(expr.rustName ?? expr.name);
  return false;
}

'''
s = s[:start] + flow + s[end:]

# ---- validateMethod: use new flow + messages + authFirst ----
old = '''    } else {
      const violation = authViolation(method, this.flowContext(method));
      if (violation && (method.isPublic !== true || state.movesOwnFunds)) {
        if (!state.hasRequireAuth || state.movesOwnFunds) {
          if (state.movesOwnFunds) {
            this.warn(
              "TSB100",
              method,
              `'${method.name}' moves the contract's own funds through tokenTransfer but never calls requireAuth() on every path`,
            );
          } else if (state.writesState) {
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
        } else {
          this.warn(
            "TSB100",
            method,
            `'${method.name}' only calls requireAuth() inside a branch or after an early return; some path runs an effect without it`,
          );
        }
      }
      if (method.isPublic !== true) {'''
new = '''    } else {
      const flow = analyzeMethodFlow(method, this.flowContext(method));
      if (flow.effectViolation) {
        const ownMessage = `'${method.name}' moves the contract's own funds through tokenTransfer but never calls requireAuth() on every path`;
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
      if (method.isPublic !== true) {'''
assert old in s
s = s.replace(old, new)

# set method.authFirst near end of validateMethod after warnings block; insert before closing method?
old = '''      if (method.isPublic !== true) {
        const finding = authParamFinding(method, this.fields);
        if (finding) {
          this.warn(
            "TSB101",
            method,
            `'${method.name}' writes global state after authorizing parameter '${finding.param}'; anyone can pass their own address (compare it with state or mark the method @public)`,
          );
        }
      }
    }
  }'''
new = '''      if (method.isPublic !== true) {
        const finding = authParamFinding(method, this.fields);
        if (finding) {
          this.warn(
            "TSB101",
            method,
            `'${method.name}' writes global state after authorizing parameter '${finding.param}'; anyone can pass their own address (compare it with state or mark the method @public)`,
          );
        }
      }
    }
    if (!method.isConstructor) method.authFirst = this.startsWithRequireAuth(method);
  }

  /** True when the first executable top-level statement calls requireAuth(). */
  private startsWithRequireAuth(method: MethodDecl): boolean {
    for (const stmt of method.body) {
      if (stmt.kind === "var") continue;
      return (
        stmt.kind === "expr" &&
        stmt.expr.kind === "call" &&
        stmt.expr.callee.kind === "prop" &&
        stmt.expr.callee.name === "requireAuth"
      );
    }
    return false;
  }'''
assert old in s
s = s.replace(old, new)
p.write_text(s)

# ---- ast.ts authFirst ----
p = base / "src/compiler/ast.ts"
s = p.read_text()
s = s.replace(
    '''  /** @view promises the method does not write state and never calls tokenTransfer. */
  isView?: boolean;''',
    '''  /** @view promises the method does not write state and never calls tokenTransfer. */
  isView?: boolean;
  /** Set by the validator: the first executable statement calls requireAuth(). */
  authFirst?: boolean;''',
)
p.write_text(s)

# ---- ir.ts: carry authFirst ----
p = base / "src/compiler/ir.ts"
s = p.read_text()
s = s.replace(
    '''  returnType: TypeRef;
  returnsResult: boolean;
  body: Stmt[];
}''',
    '''  returnType: TypeRef;
  returnsResult: boolean;
  /** First executable statement calls requireAuth(); used by generated negative auth tests. */
  authFirst?: boolean;
  body: Stmt[];
}''',
    1,
)
# find where functions built: copy flag from method
old = "    returnType: method.returnType,\n    returnsResult,"
assert old in s
s = s.replace(old, "    returnType: method.returnType,\n    returnsResult,\n    ...(method.authFirst === true ? { authFirst: true } : {}),")
p.write_text(s)

# ---- emit-tests.ts: negative auth test ----
p = base / "src/compiler/emit-tests.ts"
s = p.read_text()
old = '''    for (const fn of this.ir.functions) {
      if (fn.isConstructor) continue;
      this.push("");
      this.emitFunctionTest(fn);
    }'''
new = '''    for (const fn of this.ir.functions) {
      if (fn.isConstructor) continue;
      this.push("");
      this.emitFunctionTest(fn);
      if (fn.authFirst === true) {
        this.push("");
        this.emitAuthRejectionTest(fn);
      }
    }'''
assert old in s
s = s.replace(old, new)
old = '''  // ---------- values ----------'''
new = '''  private emitAuthRejectionTest(fn: IRFunction): void {
    const name = snakeCase(fn.rustName);
    const args = fn.params.map((param) => `&${this.defaultValue(param.type)}`);
    this.push("#[test]");
    this.push(`fn ${name}_without_auth_is_rejected() {`);
    this.push(`    let ${ENV} = soroban_sdk::Env::default();`);
    this.push(`    let contract_id = ${ENV}.register(${this.ir.name}, ${this.registration});`);
    this.push(`    let client = ${this.ir.name}Client::new(&${ENV}, &contract_id);`);
    this.push(`    // No mock_all_auths(): requireAuth() on the real host must reject the call.`);
    this.push(`    let result = client.try_${fn.rustName}(${args.join(", ")});`);
    this.push(`    assert!(result.is_err(), "${fn.rustName} must require authorization");`);
    this.push("}");
  }

  // ---------- values ----------'''
assert old in s
s = s.replace(old, new)
p.write_text(s)

# ---- deploy-examples.sh: N5 visible stderr ----
p = base / "scripts/deploy-examples.sh"
s = p.read_text()
s = s.replace(" 2>/dev/null", "")
p.write_text(s)
print("w1 applied")
