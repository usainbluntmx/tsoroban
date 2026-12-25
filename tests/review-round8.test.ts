import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { planBehaviorAssertions } from "../src/compiler/static-eval.js";
import { contract, diagnosticsOf } from "./helpers.js";

function warningsOf(source: string): { code: string; message: string }[] {
  return diagnosticsOf(source)
    .filter((d) => d.severity === "warning")
    .map((d) => ({ code: d.code, message: d.message }));
}

function plans(source: string): { name: string; kind: string; detail: string; isDefault: boolean }[] {
  const outcome = checkSource(source, "fixture.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return planBehaviorAssertions(outcome.ir).map((plan) => ({
    name: plan.fn.name,
    kind: plan.kind,
    detail: plan.variant ?? plan.rustValue ?? "",
    isDefault: plan.isDefault,
  }));
}

function emitSource(source: string): string {
  const outcome = checkSource(source, "fixture.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

describe("U1: the static evaluator clones Vec state and terminates", () => {
  it("plans the right length for a loop that pushes while iterating state Vec", () => {
    const source = `@contract
export class Crece {
  @persistent list: Vec<u32>;
  @constructor init(): void { this.list = [1]; }
  @public f(): u32 {
    for (const x of this.list) { this.list.push(x); }
    return this.list.len();
  }
}
`;
    const started = Date.now();
    const result = plans(source);
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual(result, [{ name: "f", kind: "value", detail: "2u32", isDefault: true }]);
    const outcome = checkSource(source, "crece.ts");
    assert.ok(outcome.ir);
    const tests = emitTests(outcome.ir);
    assert.match(tests, /assert_eq!\(value, 2u32, "f return value with default arguments"\)/);
  });
});

describe("U2: the static evaluator does not predict host aborts", () => {
  const abortCases: Record<string, string> = {
    underflow: `@contract
export class C {
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  f(x: u32): u32 { return x - 1; }
}
`,
    "div-zero": `@contract
export class C {
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  f(x: u32): u32 { const q: u32 = 10 / x; return 5; }
}
`,
    "div-before-throw": `@error
export enum Error { Bad = 1 }
@contract
export class C {
  @instance n: u32;
  @constructor init(): void { this.n = 0; }
  f(x: u32): u32 { const y: u32 = 10 / x; if (x == 0) throw Error.Bad; return 5; }
}
`,
    "unset-state": `@contract
export class C {
  @instance owner: Address;
  setup(): u32 { this.owner.requireAuth(); return 1; }
}
`,
    "vec-set-out-of-range": `@contract
export class C {
  @persistent list: Vec<u32>;
  f(i: u32): u32 { this.list.set(i, 5); return 7; }
}
`,
    "auth-twice": `@contract
export class C {
  f(who: Address): u32 { who.requireAuth(); who.requireAuth(); return 1; }
}
`,
  };
  for (const [name, source] of Object.entries(abortCases)) {
    it(`emits no default-argument behavior test for ${name}`, () => {
      // A non-default argument can still take a path that does not trap; what must never be
      // predicted is the default call, which aborts on the host.
      assert.deepEqual(plans(source).filter((plan) => plan.isDefault), []);
      const outcome = checkSource(source, `${name}.ts`);
      assert.ok(outcome.ir);
      const tests = emitTests(outcome.ir);
      assert.doesNotMatch(tests, /_returns_default_value|_rejects_default_arguments/);
    });
  }

  it("models a local Vec copy (push on the copy does not grow state)", () => {
    const source = `@contract
export class C {
  @persistent list: Vec<u32>;
  f(): u32 { let v: Vec<u32> = this.list; v.push(1); return this.list.len(); }
}
`;
    assert.deepEqual(plans(source), [{ name: "f", kind: "value", detail: "0u32", isDefault: true }]);
    const outcome = checkSource(source, "copy.ts");
    assert.ok(outcome.ir);
    assert.match(emitTests(outcome.ir), /assert_eq!\(value, 0u32, "f return value/);
  });
});

describe("U3: switch payload bindings are unknown origins", () => {
  it("warns TSB100 when a switch binding is the source of tokenTransfer or a client call", () => {
    const source = `@union
export interface Cmd {
  Pay(from: Address, x: i128): void;
  Stop: void;
}
@contract
export class C {
  @instance tk: Address;
  @instance n: u32;
  @public
  f(c: Cmd, to: Address): void {
    switch (c) {
      case Cmd.Pay(from, x): tokenTransfer(this.tk, from, to, x);
      case Cmd.Stop: this.n = 1;
    }
  }
}
`;
    const warnings = warningsOf(source);
    assert.ok(warnings.some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
    const client = `@client
export interface Token {
  // @view
  balance(owner: Address): i128;
  transfer(from: Address, to: Address, amount: i128): void;
}
@union
export interface Cmd {
  Pay(from: Address, x: i128): void;
  Stop: void;
}
@contract
export class C {
  @instance tk: Address;
  @instance n: u32;
  @public
  f(c: Cmd, to: Address): void {
    const t: Token = clientAt(Token, this.tk);
    switch (c) {
      case Cmd.Pay(from, x): t.transfer(from, to, x);
      case Cmd.Stop: this.n = 1;
    }
  }
}
`;
    assert.ok(warningsOf(client).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
  });

  it("does not warn when the switch binding is rejected by a real contractAddress() guard", () => {
    const source = `@error
export enum Error { Bad = 1 }
@union
export interface Cmd {
  Pay(from: Address, x: i128): void;
  Stop: void;
}
@contract
export class C {
  @instance tk: Address;
  @public
  f(c: Cmd, to: Address): void {
    switch (c) {
      case Cmd.Pay(from, x): {
        if (from == contractAddress()) throw Error.Bad;
        tokenTransfer(this.tk, from, to, x);
      }
      case Cmd.Stop: { }
    }
  }
}
`;
    assert.deepEqual(warningsOf(source), []);
  });
});

describe("U4: contractAddress() inside struct/array aggregates sent to clients or saved in locals", () => {
  const receiver = `@client
export interface Recv {
  pagar(p: Pay): void;
  pagarList(items: Vec<Pay>): void;
}
interface Pay { from: Address; to: Address; amount: i128 }
`;
  it("warns when a struct or array literal carries contractAddress()", () => {
    const struct = contract(
      `
  @instance tk: Address;
  @public
  f(to: Address, x: i128): void {
    const t: Recv = clientAt(Recv, this.tk);
    t.pagar({ from: contractAddress(), to: to, amount: x });
  }
`,
      receiver,
    );
    assert.ok(warningsOf(struct).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
    const list = contract(
      `
  @instance tk: Address;
  @public
  f(to: Address, x: i128): void {
    const t: Recv = clientAt(Recv, this.tk);
    const items: Vec<Pay> = [{ from: contractAddress(), to: to, amount: x }];
    t.pagarList(items);
  }
`,
      receiver,
    );
    assert.ok(warningsOf(list).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
  });

  it("warns when the aggregate was saved in a local first", () => {
    const source = contract(
      `
  @instance tk: Address;
  @public
  f(to: Address, x: i128): void {
    const t: Recv = clientAt(Recv, this.tk);
    const p: Pay = { from: contractAddress(), to: to, amount: x };
    t.pagar(p);
  }
`,
      receiver,
    );
    assert.ok(warningsOf(source).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
  });

  it("still ignores a numeric argument passed to a client", () => {
    const prelude = `@client
export interface Poke { poke(n: u32): void }
`;
    const source = contract(
      `
  @instance n: u32;
  @instance owner: Address;
  @public
  touch(): void {
    const p: Poke = clientAt(Poke, this.owner);
    p.poke(this.n);
  }
`,
      prelude,
    );
    assert.deepEqual(warningsOf(source), []);
  });
});

describe("U5: inverted guards, continue guards and large numeric literals", () => {
  const prelude = `@error
export enum Error { Bad = 1 }
`;
  it("accepts the != guard around the effect and the == guard with continue inside a loop", () => {
    const inverted = contract(
      `
  @instance tk: Address;
  @public
  f(from: Address, to: Address, x: i128): void {
    if (from != contractAddress()) {
      tokenTransfer(this.tk, from, to, x);
    }
  }
`,
      prelude,
    );
    assert.deepEqual(warningsOf(inverted), []);
    const continued = contract(
      `
  @instance tk: Address;
  @public
  f(list: Vec<Address>, to: Address): void {
    for (const from of list) {
      if (from == contractAddress()) {
        continue;
      }
      tokenTransfer(this.tk, from, to, 1n);
    }
  }
`,
      prelude,
    );
    assert.deepEqual(warningsOf(continued), []);
  });

  it("suffixes large integer literals so comparisons compile", () => {
    const source = contract(`
  @public
  big(): bool {
    return 3000000000 > 1;
  }
  @public
  neg(x: i64): i64 {
    const y: i64 = -2147483649n;
    return x + y;
  }
`);
    const rust = emitSource(source);
    assert.match(rust, /return 3000000000u32 > 1;/);
    assert.match(rust, /let y: i64 = -2147483649i64;/);
  });
});
