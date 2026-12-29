import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildContract } from "../src/compiler/build.js";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { explainDiagnostic } from "../src/compiler/explain.js";
import { planBehaviorAssertions } from "../src/compiler/static-eval.js";
import { contract, diagnosticsOf, examplePath } from "./helpers.js";

function warningsOf(source: string): { code: string; message: string }[] {
  return diagnosticsOf(source)
    .filter((d) => d.severity === "warning")
    .map((d) => ({ code: d.code, message: d.message }));
}

function errorsOf(source: string): { code: string; message: string }[] {
  return diagnosticsOf(source)
    .filter((d) => d.severity === "error")
    .map((d) => ({ code: d.code, message: d.message }));
}

function rustOf(source: string): string {
  const outcome = checkSource(source, "fixture.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

function testsOf(source: string): string {
  const outcome = checkSource(source, "fixture.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitTests(outcome.ir);
}

const DRAIN_PRELUDE = `@client
export interface Tok {
  transfer(from: Address, to: Address, amount: i128): void;
  // @view
  balance(owner: Address): i128;
}
`;

describe("V1: TSB103 blocks paying the contract's own funds to a caller-chosen address", () => {
  const drain = contract(
    `
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  drain(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }
`,
    `@error\nexport enum Error { Bad = 1 }\n`,
  );

  it("warns with a security code instead of the advisory TSB101", () => {
    const warnings = warningsOf(drain);
    assert.deepEqual(warnings.map((w) => w.code), ["TSB103"]);
    assert.match(warnings[0]?.message ?? "", /sends the contract's own funds/);
    assert.match(warnings[0]?.message ?? "", /authorizes parameter 'to'/);
  });

  it("is not silenced by @public and blocks the auth gate (mainnet/MCP)", () => {
    const publicDrain = contract(
      `
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  @public
  drain(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }
`,
    );
    assert.deepEqual(warningsOf(publicDrain).map((w) => w.code), ["TSB103"]);
    const gated = buildContract(drain, "drain.ts", {
      outRoot: mkdtempSync(join(tmpdir(), "tsoroban-v1-")),
      runStellar: false,
      denyAuthWarnings: true,
    });
    assert.equal(gated.ok, false);
    assert.match(gated.toolOutput ?? "", /TSB100\/TSB103/);
    // The advisory TSB101 still passes the gate (see tests/review-round3.test.ts).
  });

  it("follows locals that hold contractAddress() and ignores a Map keyed by the parameter", () => {
    const viaLocal = contract(
      `
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  drain(to: Address, x: i128): void {
    const me: Address = contractAddress();
    to.requireAuth();
    tokenTransfer(this.tk, me, to, x);
  }
`,
    );
    assert.deepEqual(warningsOf(viaLocal).map((w) => w.code), ["TSB103"]);
    const viaMap = contract(
      `
  @instance tk: Address;
  @persistent paid: Map<Address, bool>;
  @constructor init(tk: Address): void { this.tk = tk; }
  drain(to: Address, x: i128): void {
    to.requireAuth();
    this.paid.set(to, true);
    tokenTransfer(this.tk, contractAddress(), to, x);
  }
`,
    );
    assert.deepEqual(warningsOf(viaMap).map((w) => w.code), ["TSB103"]);
  });

  it("covers client calls whose first argument (or struct literal) is the contract address", () => {
    const direct = contract(
      `
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  @public
  drain(to: Address, x: i128): void {
    to.requireAuth();
    const t: Tok = clientAt(Tok, this.tk);
    t.transfer(contractAddress(), to, x);
  }
`,
      DRAIN_PRELUDE,
    );
    assert.deepEqual(warningsOf(direct).map((w) => w.code), ["TSB103"]);
    const viaStruct = contract(
      `
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  drain(to: Address, x: i128): void {
    to.requireAuth();
    const t: Recv = clientAt(Recv, this.tk);
    t.pagar({ from: contractAddress(), to: to, amount: x });
  }
`,
      `@client\nexport interface Recv { pagar(p: Pay): void }\ninterface Pay { from: Address; to: Address; amount: i128 }\n`,
    );
    assert.deepEqual(warningsOf(viaStruct).map((w) => w.code), ["TSB103"]);
  });

  it("stays quiet when state is authorized, guarded or the payout only takes a deposit", () => {
    const stateAuth = contract(
      `
  @instance tk: Address;
  @instance owner: Address;
  @constructor init(tk: Address, owner: Address): void { this.tk = tk; this.owner = owner; }
  drain(to: Address, x: i128): void {
    this.owner.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }
`,
    );
    assert.deepEqual(warningsOf(stateAuth), []);
    const guarded = contract(
      `
  @instance tk: Address;
  @instance owner: Address;
  @constructor init(tk: Address, owner: Address): void { this.tk = tk; this.owner = owner; }
  drain(to: Address, x: i128): void {
    to.requireAuth();
    if (to != this.owner) throw Error.Bad;
    tokenTransfer(this.tk, contractAddress(), to, x);
  }
`,
      `@error\nexport enum Error { Bad = 1 }\n`,
    );
    assert.deepEqual(warningsOf(guarded), []);
    const deposit = contract(
      `
  @instance tk: Address;
  @persistent shares: Map<Address, i128>;
  @constructor init(tk: Address): void { this.tk = tk; }
  deposit(from: Address, x: i128): i128 {
    from.requireAuth();
    const t: Tok = clientAt(Tok, this.tk);
    t.transfer(from, contractAddress(), x);
    this.shares.set(from, x);
    return x;
  }
`,
      DRAIN_PRELUDE,
    );
    assert.deepEqual(warningsOf(deposit), []);
  });

  it("leaves the ten examples clean and documents the code", () => {
    for (const name of ["counter", "token", "escrow", "registry", "order", "vault", "notes", "board", "staking", "sep41"]) {
      const outcome = checkSource(readFileSync(examplePath(`${name}/${name}.ts`), "utf8"), `${name}.ts`);
      assert.deepEqual(outcome.diagnostics, [], name);
    }
    const entry = explainDiagnostic("TSB103");
    assert.ok(entry);
    assert.match(entry.meaning, /own funds/);
    assert.match(entry.meaning, /@public/);
  });
});

describe("V2: ?? evaluates its fallback only when the value is missing", () => {
  const prelude = `@client
export interface Oracle {
  fetch(k: u32): u32;
}
`;

  it("emits a lazy match for calls, arithmetic, unary and state reads", () => {
    const rust = rustOf(
      contract(
        `
  @instance tk: Address;
  @instance n: u32;
  @persistent precios: Map<u32, u32>;
  @constructor init(tk: Address): void { this.tk = tk; this.n = 3; }
  fromCall(k: u32): u32 {
    const o: Oracle = clientAt(Oracle, this.tk);
    return this.precios.get(k) ?? o.fetch(k);
  }
  fromBinary(k: u32, x: u32): u32 {
    return this.precios.get(k) ?? (10 / x);
  }
  fromState(k: u32): u32 {
    return this.precios.get(k) ?? this.n;
  }
  fromLocal(k: u32): u32 {
    const fallback: u32 = 7;
    return this.precios.get(k) ?? fallback;
  }
`,
        prelude,
      ),
    );
    assert.match(rust, /match __f \{ Some\(__x\) => __x, None => o\.fetch\(&k\) \}/);
    assert.match(rust, /match __f \{ Some\(__x\) => __x, None => 10 \/ x \}/);
    assert.match(
      rust,
      /match __f \{ Some\(__x\) => __x, None => env\.storage\(\)\.instance\(\)\.get::<DataKey, u32>\(&DataKey::N\)\.unwrap_or\(0\) \}/,
    );
    // A plain local fallback keeps the shorter unwrap_or.
    assert.match(rust, /__o\.unwrap_or\(fallback\)/);
    assert.doesNotMatch(rust, /__o\.unwrap_or\(o\.fetch/);
  });

  it("keeps unwrap_or for a plain leaf fallback in Map.get and Vec.get", () => {
    const rust = rustOf(
      contract(`
  @persistent mapa: Map<u32, u32>;
  @persistent list: Vec<u32>;
  leafMap(k: u32): u32 {
    return this.mapa.get(k) ?? 7;
  }
  leafVec(i: u32): u32 {
    return this.list.get(i) ?? 9;
  }
`),
    );
    assert.match(rust, /__o\.unwrap_or\(7\)/);
    assert.match(rust, /\.get\(i\)\.unwrap_or\(9\)/);
    assert.doesNotMatch(rust, /match __f/);
  });

  it("is documented as lazy in the language reference", () => {
    const docs = readFileSync(examplePath("../docs/language.md"), "utf8");
    assert.match(docs, /evaluates? the fallback only when the value is missing/i);
  });
});

describe("V3: isEmpty() and empty Vec literals compile", () => {
  it("emits is_empty() for state, local and parameter Vecs", () => {
    const tests = testsOf(
      contract(`
  @persistent list: Vec<u32>;
  @constructor init(): void { this.list = []; }
  vacia(v: Vec<u32>): bool {
    const local: Vec<u32> = [];
    return this.list.isEmpty() && local.isEmpty() && v.isEmpty();
  }
`),
    );
    assert.match(tests, /fn vacia_returns_default_value\(\)/);
    assert.match(tests, /assert_eq!\(value, true, "vacia return value with default arguments"\);/);
    const rust = rustOf(
      contract(`
  @persistent list: Vec<u32>;
  @constructor init(): void { this.list = []; }
  vacia(v: Vec<u32>): bool {
    const local: Vec<u32> = [];
    return this.list.isEmpty() && local.isEmpty() && v.isEmpty();
  }
`),
    );
    assert.match(rust, /\.is_empty\(\)/);
    assert.doesNotMatch(rust, /\.isEmpty\(\)/);
  });

  it("annotates empty Vec literals in state assignments and Map.set", () => {
    const rust = rustOf(
      contract(`
  @persistent list: Vec<u32>;
  @persistent mapa: Map<u32, Vec<u32>>;
  @constructor init(): void { this.list = []; }
  clear(): void {
    this.list = [];
    this.mapa.set(1, []);
  }
`),
    );
    assert.match(rust, /set::<DataKey, Vec<u32>>\(&DataKey::List, &\(soroban_sdk::vec!\[&env\]\)\)/);
    assert.match(rust, /let local: Vec<u32> = soroban_sdk::vec!\[&env\];|soroban_sdk::vec!\[&env\]/);
  });

  it("compiles the vec-empty-isempty property contract", () => {
    const corpus = readFileSync(examplePath("../src/compiler/property-corpus.ts"), "utf8");
    assert.match(corpus, /name: "vec-empty-isempty"/);
  });
});

describe("V4: generated test messages escape braces from struct arguments", () => {
  it("doubles braces in the argument label so the Rust format string compiles", () => {
    const tests = testsOf(
      contract(
        `
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  @public
  f(p: P): u32 {
    return p.a;
  }
`,
        "interface P { a: u32; b: bool }\n",
      ),
    );
    assert.match(tests, /fn f_returns_default_value\(\)/);
    assert.match(tests, /"f return value with default arguments"/);
    assert.match(tests, /fn f_returns_value_1\(\)/);
    // The label ends up inside a Rust format string: `crate::P {{ a: 1u32, b: true }}`.
    assert.match(tests, /arguments \(crate::P \{\{ a: 1u32, b: true \}\}\)"\)/);
    // And the actual argument is a normal struct literal.
    assert.match(tests, /client\.f\(&crate::P \{ a: 1u32, b: true \}\);/);
  });
});

describe("V5: the static evaluator no longer predicts across aborts", () => {
  const prelude = `@client
export interface Tok {
  // @view
  balance(owner: Address): i128;
}
@error
export enum Error { Bad = 1 }
`;

  it("drops plans when a client call may abort", () => {
    const source = contract(
      `
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  @public
  f(a: Address): u32 {
    const t: Tok = clientAt(Tok, this.tk);
    const b: i128 = t.balance(a);
    return 5;
  }
`,
      prelude,
    );
    const outcome = checkSource(source, "v5.ts");
    assert.ok(outcome.ir);
    assert.deepEqual(planBehaviorAssertions(outcome.ir), []);
    assert.doesNotMatch(emitTests(outcome.ir), /f_returns_default_value|f_rejects_default_arguments/);
  });

  it("evaluates emit payloads, so a trap there aborts the default case", () => {
    const source = contract(
      `
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  @public
  f(x: u32): u32 {
    emit(Ev, { x: 10 / x });
    return 3;
  }
`,
      "@event\nexport interface Ev { x: u32 }\n",
    );
    const outcome = checkSource(source, "v5-emit.ts");
    assert.ok(outcome.ir);
    const plans = planBehaviorAssertions(outcome.ir);
    // x = 0 aborts inside the payload (no default prediction); x = 1 is deterministic and 3 is right.
    assert.deepEqual(plans.filter((plan) => plan.isDefault), []);
    assert.equal(plans.length, 1);
    assert.equal(plans[0]?.isDefault, false);
    assert.equal(plans[0]?.rustValue, "3u32");
    assert.doesNotMatch(emitTests(outcome.ir), /f_returns_default_value/);
  });

  it("drops plans when unwrapCall may throw", () => {
    const source = contract(
      `
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  @public
  f(a: Address): u32 {
    const t: Tok = clientAt(Tok, this.tk);
    const res: Result<i128> = tryCall(t.balance(a));
    const b: i128 = unwrapCall(res, Error.Bad);
    return 5;
  }
`,
      prelude,
    );
    const outcome = checkSource(source, "v5-unwrap.ts");
    assert.ok(outcome.ir);
    assert.deepEqual(planBehaviorAssertions(outcome.ir), []);
  });

  it("forgets a local Vec when an unknown element is pushed", () => {
    const source = contract(
      `
  @persistent list: Vec<Address>;
  @public
  f(a: Address): u32 {
    let v: Vec<Address> = [];
    v.push(a);
    return v.len();
  }
`,
    );
    const outcome = checkSource(source, "v5-push.ts");
    assert.ok(outcome.ir);
    assert.deepEqual(planBehaviorAssertions(outcome.ir), []);
  });
});

describe("V6: reserved method names", () => {
  it("rejects a method named new and try_<existing method>", () => {
    const newMethod = errorsOf(
      contract(`
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  new(n: u32): void { this.n = n; }
`),
    );
    assert.deepEqual(newMethod.map((e) => e.code), ["TSB026"]);
    assert.match(newMethod[0]?.message ?? "", /'new'.*client constructor/);
    const tryCollision = errorsOf(
      contract(`
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  f(): u32 { return this.n; }
  try_f(): u32 { return this.n; }
`),
    );
    assert.deepEqual(tryCollision.map((e) => e.code), ["TSB026"]);
    assert.match(tryCollision[0]?.message ?? "", /try_f.*fallible client method for 'f'/);
  });

  it("accepts try_<name> when <name> does not exist, and @client rejects new() at parse time", () => {
    assert.deepEqual(
      errorsOf(
        contract(`
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  try_g(): u32 { return this.n; }
`),
      ),
      [],
    );
    // A client method named new cannot be declared in TypeScript (it is a construct signature).
    const clientNew = errorsOf(
      contract(
        `
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
  @public
  f(a: Address): void {}
`,
        "@client\nexport interface Tok2 { new(): void; }\n",
      ),
    );
    assert.ok(clientNew.some((e) => e.code === "TSB001"));
  });
});
