import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { contract, diagnosticsOf } from "./helpers.js";

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  const errors = outcome.diagnostics.filter((d) => d.severity === "error");
  assert.deepEqual(errors, [], errors.map((e) => e.message).join("\n"));
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

function warningsOf(source: string): { code: string; message: string }[] {
  return diagnosticsOf(source)
    .filter((d) => d.severity === "warning")
    .map((d) => ({ code: d.code, message: d.message }));
}

describe("T1: numeric literal state writes pin the storage value type", () => {
  const source = `@contract
export class Literals {
  @instance n: u32;
  @instance big: i128;
  @persistent m: Map<u32, i128>;

  @constructor
  init(): void {
    this.n = 0;
    this.big = 5n;
  }

  @public
  write(x: u32): void {
    this.n = 3 + 4;
    this.n = x;
    this.big = -5n;
    this.m.set(1, 9n);
  }
}
`;
  it("emits set::<DataKey, T> for literal-only values and plain set for typed locals", () => {
    const rust = emitSource(source);
    assert.match(rust, /instance\(\)\.set::<DataKey, u32>\(&DataKey::N, &0\);/);
    assert.match(rust, /instance\(\)\.set::<DataKey, i128>\(&DataKey::Big, &5\);/);
    assert.match(rust, /instance\(\)\.set::<DataKey, u32>\(&DataKey::N, &\(3 \+ 4\)\);/);
    assert.match(rust, /instance\(\)\.set::<DataKey, i128>\(&DataKey::Big, &\(-5\)\);/);
    assert.match(rust, /\.set::<DataKey, i128>\(&__k, &9\);/);
    assert.match(rust, /instance\(\)\.set\(&DataKey::N, &x\);/);
  });
});

describe("T2: parameters and for...of bindings are unknown fund origins", () => {
  it("warns TSB100 when @public transfers from an Address parameter", () => {
    const source = contract(`
  @instance token: Address;
  @public
  f(from: Address, to: Address, x: i128): void {
    tokenTransfer(this.token, from, to, x);
  }
`);
    const warnings = warningsOf(source);
    assert.equal(warnings.length, 1, warnings.map((w) => w.message).join("\n"));
    assert.equal(warnings[0]?.code, "TSB100");
    assert.match(warnings[0]?.message ?? "", /contract's own funds/);
    assert.doesNotMatch(warnings[0]?.message ?? "", /through tokenTransfer/);
  });

  it("warns when a for...of binding over Vec<Address> is used as the source", () => {
    const source = contract(`
  @instance token: Address;
  @public
  drainAll(list: Vec<Address>, to: Address): void {
    for (const from of list) {
      tokenTransfer(this.token, from, to, 1n);
    }
  }
`);
    assert.ok(warningsOf(source).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
  });

  it("accepts a real contractAddress() guard before using the parameter", () => {
    const source = contract(
      `
  @instance token: Address;
  @public
  f(from: Address, to: Address, x: i128): void {
    if (from == contractAddress()) throw Error.Bad;
    tokenTransfer(this.token, from, to, x);
  }
`,
      "@error\nexport enum Error { Bad = 1 }\n",
    );
    assert.deepEqual(warningsOf(source), []);
  });

  it("does not treat from == contractAddress() inside a non-exiting if as a guard", () => {
    const source = contract(`
  @instance token: Address;
  @instance seen: u32;
  @public
  f(from: Address, to: Address, x: i128): void {
    if (from == contractAddress()) {
      this.seen = 1;
    }
    tokenTransfer(this.token, from, to, x);
  }
`);
    assert.ok(warningsOf(source).some((w) => w.code === "TSB100"));
  });
});

describe("T3: missing-auth assertions match the SDK error shape per method", () => {
  it("uses result.is_err() for methods without throw and matches Err(Err(_)) with throw", () => {
    const fixture = `@contract
export class Shapes {
  @instance n: u32;

  @constructor
  init(): void {
    this.n = 0;
  }

  bump(by: Address): u32 {
    by.requireAuth();
    this.n = this.n + 1;
    return this.n;
  }

  guarded(by: Address): u32 {
    by.requireAuth();
    if (this.n == 0) throw Error.Empty;
    return this.n;
  }
}

@error
export enum Error { Empty = 1 }
`;
    const outcome = checkSource(fixture, "shapes.ts");
    assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
    assert.ok(outcome.ir);
    const tests = emitTests(outcome.ir);
    const bump = tests.slice(tests.indexOf("fn bump_without_auth_is_rejected"), tests.indexOf("fn guarded_without_auth_is_rejected"));
    assert.match(bump, /assert!\(result\.is_err\(\), "bump must require authorization"\)/);
    assert.doesNotMatch(bump, /matches!\(result/);
    const guarded = tests.slice(tests.indexOf("fn guarded_without_auth_is_rejected"));
    assert.match(guarded, /assert!\(matches!\(result, Err\(Err\(_\)\)\), "guarded must require authorization"\)/);
  });
});

describe("T4: Vec state field get(...) ?? default emits a real Vec get", () => {
  it("emits .get(index).unwrap_or(default) without throwing in the emitter", () => {
    const source = contract(`
  @persistent list: Vec<u32>;
  @public
  push(v: u32): void {
    this.list.push(v);
  }
  @view
  first(): u32 {
    return this.list.get(0) ?? 0;
  }
`);
    const rust = emitSource(source);
    assert.match(rust, /Option<Vec<u32>>/);
    assert.match(rust, /\.get\(0\)\.unwrap_or\(0\)/);
    assert.match(rust, /pub fn first\(env: Env\) -> u32/);
  });
});

describe("T5: markers, messages and marker positions", () => {
  it("does not treat '// @view is not valid here' as a marker", () => {
    const prelude = `@client
export interface Token {
  // @view is not valid here
  transfer(from: Address, to: Address, amount: i128): void;
}
`;
    const source = contract(
      `
  @instance token: Address;
  @view
  f(to: Address, x: i128): void {
    const t: Token = clientAt(Token, this.token);
    t.transfer(contractAddress(), to, x);
  }
`,
      prelude,
    );
    const codes = diagnosticsOf(source).map((d) => d.code);
    assert.ok(codes.includes("TSB028"));
    assert.ok(codes.includes("TSB102"));
  });

  it("requires the marker on the immediately preceding line", () => {
    const prelude = `@client
export interface Token {
  // @view
  // extra comment in between
  balance(owner: Address): i128;
}
`;
    const source = contract(
      `
  @instance token: Address;
  @view
  bal(): i128 {
    const t: Token = clientAt(Token, this.token);
    return t.balance(contractAddress());
  }
`,
      prelude,
    );
    const codes = diagnosticsOf(source).map((d) => d.code);
    assert.ok(codes.includes("TSB028"));
    assert.ok(codes.includes("TSB102"));
  });

  it("warns TSB102 for multi-line JSDoc with @view", () => {
    const prelude = `@client
export interface Token {
  /**
   * @view
   */
  balance(owner: Address): i128;
}
`;
    const source = contract(
      `
  @instance token: Address;
  @view
  bal(): i128 {
    const t: Token = clientAt(Token, this.token);
    return t.balance(contractAddress());
  }
`,
      prelude,
    );
    const codes = diagnosticsOf(source).map((d) => d.code);
    assert.ok(codes.includes("TSB028"));
    assert.ok(codes.includes("TSB102"));
  });

  it("does not call a @client argument own-funds when its type is u32", () => {
    const prelude = `@client
export interface Poke {
  poke(n: u32): void;
}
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
