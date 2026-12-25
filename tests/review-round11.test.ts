import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildContract } from "../src/compiler/build.js";
import { checkSource } from "../src/compiler/check.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { planBehaviorAssertions } from "../src/compiler/static-eval.js";
import { contract, diagnosticsOf } from "./helpers.js";

function warningsOf(source: string): { code: string; message: string }[] {
  return diagnosticsOf(source)
    .filter((d) => d.severity === "warning")
    .map((d) => ({ code: d.code, message: d.message }));
}

const DRAIN = `
  @instance tk: Address;
  @constructor init(tk: Address): void { this.tk = tk; }
`;

describe("W1: TSB103/TSB101 follow local aliases of an authorized Address parameter", () => {
  it("warns TSB103 when the alias is authorized and the contract pays out", () => {
    const source = contract(
      `${DRAIN}
  @public
  aliasDrain(to: Address): void {
    const who: Address = to;
    who.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, 1n);
  }
`,
    );
    const warnings = warningsOf(source);
    assert.deepEqual(warnings.map((w) => w.code), ["TSB103"]);
    assert.match(warnings[0]?.message ?? "", /authorizes parameter 'to'/);
    const gated = buildContract(source, "alias.ts", {
      outRoot: mkdtempSync(join(tmpdir(), "tsoroban-w1-")),
      runStellar: false,
      denyAuthWarnings: true,
    });
    assert.equal(gated.ok, false);
  });

  it("follows chains of aliases and reports the original parameter", () => {
    const source = contract(`${DRAIN}
  @public
  aliasDrain(to: Address): void {
    const first: Address = to;
    const second: Address = first;
    second.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, 1n);
  }
`);
    const warnings = warningsOf(source);
    assert.deepEqual(warnings.map((w) => w.code), ["TSB103"]);
    assert.match(warnings[0]?.message ?? "", /parameter 'to'/);
  });

  it("warns TSB101 when an alias of the parameter is authorized before a state write", () => {
    const source = contract(`
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  setn(who: Address): void {
    const alias: Address = who;
    alias.requireAuth();
    this.n = 1;
  }
`);
    const warnings = warningsOf(source);
    assert.deepEqual(warnings.map((w) => w.code), ["TSB101"]);
    assert.match(warnings[0]?.message ?? "", /authorizing parameter 'who'/);
  });

  it("clears the warning when the guard compares the alias with state", () => {
    const source = contract(
      `
  @instance tk: Address;
  @instance owner: Address;
  @constructor init(tk: Address, owner: Address): void { this.tk = tk; this.owner = owner; }
  aliasDrain(to: Address): void {
    const who: Address = to;
    who.requireAuth();
    if (who != this.owner) throw Error.Bad;
    tokenTransfer(this.tk, contractAddress(), to, 1n);
  }
`,
      `@error\nexport enum Error { Bad = 1 }\n`,
    );
    assert.deepEqual(warningsOf(source), []);
  });
});

describe("W2: a local that no longer holds contractAddress() is not own funds", () => {
  it("drops the mark when the local is reassigned to something else", () => {
    const source = contract(`${DRAIN}
  drain(to: Address): void {
    to.requireAuth();
    let me: Address = contractAddress();
    me = to;
    tokenTransfer(this.tk, me, to, 1n);
  }
`);
    assert.deepEqual(warningsOf(source), []);
  });

  it("keeps the mark when the local is reassigned to contractAddress()", () => {
    const source = contract(`${DRAIN}
  drain(to: Address): void {
    to.requireAuth();
    let me: Address = to;
    me = contractAddress();
    tokenTransfer(this.tk, me, to, 1n);
  }
`);
    assert.deepEqual(warningsOf(source).map((w) => w.code), ["TSB103"]);
  });
});

describe("P2-5: one combined vector for every overridable parameter", () => {
  it("adds an all-alternates case when two parameters have alternates", () => {
    const source = contract(`
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  @public
  f(a: u32, b: u32): u32 {
    if (a == 1 && b == 1) {
      return 7;
    }
    return 0;
  }
`);
    const outcome = checkSource(source, "combo.ts");
    assert.ok(outcome.ir);
    const plans = planBehaviorAssertions(outcome.ir);
    assert.equal(plans.length, 4);
    assert.deepEqual(
      plans.map((plan) => ({ isDefault: plan.isDefault, indexes: plan.overrides.map((o) => o.index) })),
      [
        { isDefault: true, indexes: [] },
        { isDefault: false, indexes: [0] },
        { isDefault: false, indexes: [1] },
        { isDefault: false, indexes: [0, 1] },
      ],
    );
    const tests = emitTests(outcome.ir);
    assert.match(tests, /fn f_returns_value_3\(\)/);
    assert.match(tests, /client\.f\(&1u32, &1u32\);/);
    assert.match(tests, /assert_eq!\(value, 7u32, "f return value with arguments \(1u32, 1u32\)"\);/);
  });

  it("does not add a combined vector for a single overridable parameter", () => {
    const source = contract(`
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  inc(x: u32): u32 {
    return x + 1;
  }
`);
    const outcome = checkSource(source, "one.ts");
    assert.ok(outcome.ir);
    assert.equal(planBehaviorAssertions(outcome.ir).length, 2);
  });
});
