import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { codesOf, contract, examplePath } from "./helpers.js";

const PROFILE = "interface P { owner: Address; score: u32; active: bool }\n";

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

describe("validate: struct field access", () => {
  it("reads fields from a struct parameter", () => {
    const source = contract(
      `
  total(p: P): u32 { return p.score; }
  isActive(p: P): bool { return p.active; }
  who(p: P): Address { return p.owner; }
`,
      PROFILE,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("reads fields from a local, a Map value and a ?? fallback", () => {
    const source = contract(
      `
  @persistent ps: Map<Address, P>;
  @instance cap: u32;

  @constructor
  init(cap: u32): void { this.cap = cap; }

  promote(owner: Address): u32 {
    const fallback: P = { owner: owner, score: 0, active: false };
    const current: P = this.ps.get(owner) ?? fallback;
    if (!current.active) {
      return 0;
    }
    return current.score;
  }

  peek(p: P): u32 { return p.score + 1; }
`,
      PROFILE,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("reads nested struct fields (a.b.c)", () => {
    const prelude =
      "interface Inner { n: u32 }\ninterface Outer { inner: Inner }\n";
    const source = contract(`\n  read(o: Outer): u32 { return o.inner.n; }\n`, prelude);
    assert.deepEqual(codesOf(source), []);
  });

  it("reads a field of a struct state field (this.box.count)", () => {
    const prelude = "interface Box { count: u32 }\n";
    const source = contract(`\n  @instance box: Box;\n  now(): u32 { return this.box.count; }\n`, prelude);
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects an unknown field → TSB002", () => {
    const source = contract(`\n  total(p: P): u32 { return p.missing; }\n`, PROFILE);
    assert.ok(codesOf(source).includes("TSB002"));
  });

  it("rejects field access on a scalar → TSB009", () => {
    const source = contract(`\n  bad(x: u32): u32 { return x.anything; }\n`);
    assert.ok(codesOf(source).includes("TSB009"));
  });

  it("rejects field access on an unwrapped Map.get → TSB011", () => {
    const source = contract(
      `
  @persistent ps: Map<Address, P>;
  bad(owner: Address): u32 { return this.ps.get(owner).score; }
`,
      PROFILE,
    );
    assert.ok(codesOf(source).includes("TSB011"));
  });
});

describe("validate: struct literals", () => {
  it("accepts a literal with a known type (let, Map.set and ?? default)", () => {
    const source = contract(
      `
  @persistent ps: Map<Address, P>;

  put(owner: Address): void {
    owner.requireAuth();
    const first: P = { owner: owner, score: 7, active: true };
    this.ps.set(owner, first);
    this.ps.set(owner, { owner: owner, score: 8, active: false });
  }

  score(owner: Address): u32 {
    const fallback: P = { owner: owner, score: 0, active: false };
    const current: P = this.ps.get(owner) ?? { owner: owner, score: 1, active: true };
    return (this.ps.get(owner) ?? fallback).score;
  }
`,
      PROFILE,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects a literal with a missing field → TSB017", () => {
    const source = contract(
      `\n  make(owner: Address): P { return { owner: owner, score: 1 }; }\n`,
      PROFILE,
    );
    assert.ok(codesOf(source).includes("TSB017"));
  });

  it("rejects a literal with an unknown field → TSB017", () => {
    const source = contract(
      `\n  make(owner: Address): P { return { owner: owner, score: 1, active: true, extra: 2 }; }\n`,
      PROFILE,
    );
    assert.ok(codesOf(source).includes("TSB017"));
  });

  it("rejects a literal with a wrong field type → TSB003", () => {
    const source = contract(
      `\n  make(owner: Address): P { return { owner: owner, score: true, active: true }; }\n`,
      PROFILE,
    );
    assert.ok(codesOf(source).includes("TSB003"));
  });

  it("rejects a literal with a duplicate field → TSB017", () => {
    const source = contract(
      `\n  make(owner: Address): P { return { owner: owner, score: 1, score: 2, active: true }; }\n`,
      PROFILE,
    );
    assert.ok(codesOf(source).includes("TSB017"));
  });

  it("rejects struct cycles (A -> B -> A) → TSB002", () => {
    const prelude =
      "interface A { b: B }\ninterface B { a: A }\n";
    const source = contract(`\n  @instance a: A;\n  get(): u32 { return 1; }\n`, prelude);
    assert.ok(codesOf(source).includes("TSB002"));
  });

  it("accepts a non-cyclic struct chain (A -> B)", () => {
    const prelude =
      "interface B { n: u32 }\ninterface A { b: B }\n";
    const source = contract(`\n  peek(a: A): u32 { return a.b.n; }\n`, prelude);
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects a literal where the expected type is not a struct → TSB009", () => {
    const source = contract(`
  @persistent m: Map<Address, i128>;
  put(owner: Address): void {
    owner.requireAuth();
    this.m.set(owner, { a: 1 });
  }
`);
    assert.ok(codesOf(source).includes("TSB009"));
  });

  it("rejects a nested literal with a wrong field type → TSB003", () => {
    const prelude =
      "interface Inner { n: u32 }\ninterface Outer { inner: Inner; flag: bool }\n";
    const source = contract(
      `\n  make(): Outer { return { inner: { n: true }, flag: false }; }\n`,
      prelude,
    );
    assert.ok(codesOf(source).includes("TSB003"));
  });
});

describe("validate: missing return path", () => {
  it("rejects a non-void method that can fall through → TSB003", () => {
    const source = contract(`
  pick(x: u32): u32 {
    if (x > 0) {
      return 1;
    }
  }
`);
    assert.ok(codesOf(source).includes("TSB003"));
  });

  it("accepts a non-void method whose if/else returns on both branches", () => {
    const source = contract(`
  pick(x: u32): u32 {
    if (x > 0) {
      return 1;
    } else {
      throw Error.A;
    }
  }
`, "@error\nexport enum Error { A = 1 }\n");
    assert.deepEqual(codesOf(source), []);
  });
});

describe("emit: structs", () => {
  it("emits Copy field reads without clones or parentheses", () => {
    const rust = emitSource(
      contract(`\n  score(p: P): u32 { return p.score; }\n`, PROFILE),
    );
    assert.match(rust, /return p\.score;/);
    assert.doesNotMatch(rust, /p\.score\.clone\(\)|\(p\)\.score/);
  });

  it("emits non-Copy field reads with a clone on a borrowed place chain", () => {
    const prelude = "interface Text { body: string }\n";
    const rust = emitSource(
      contract(
        `\n  read(t: Text): string { return t.body; }\n`,
        prelude,
      ),
    );
    assert.match(rust, /return t\.body\.clone\(\);/);
    assert.doesNotMatch(rust, /t\.clone\(\)|\(t\)/);
  });

  it("emits nested field reads as a place chain", () => {
    const prelude =
      "interface Inner { n: u32 }\ninterface Outer { inner: Inner }\n";
    const rust = emitSource(contract(`\n  read(o: Outer): u32 { return o.inner.n; }\n`, prelude));
    assert.match(rust, /return o\.inner\.n;/);
    assert.doesNotMatch(rust, /\(\(o\)\.inner|\.clone\(\)/);
  });

  it("emits a struct literal as StructName { field: value, ... }", () => {
    const rust = emitSource(
      contract(
        `
  @persistent ps: Map<Address, P>;
  put(owner: Address): void {
    owner.requireAuth();
    const first: P = { owner: owner, score: 7, active: true };
    this.ps.set(owner, first);
  }
`,
        PROFILE,
      ),
    );
    assert.match(rust, /let first: P = P \{ owner: owner\.clone\(\), score: 7, active: true \};/);
    assert.match(rust, /set\(&__k, &first\)/);
  });

  it("inlines a struct literal into Map.set", () => {
    const rust = emitSource(
      contract(
        `
  @persistent ps: Map<Address, P>;
  put(owner: Address): void {
    owner.requireAuth();
    this.ps.set(owner, { owner: owner, score: 1, active: false });
  }
`,
        PROFILE,
      ),
    );
    assert.match(rust, /set\(&__k, &\(P \{ owner: owner, score: 1, active: false \}\)\)/);
  });

  it("wraps explicit returns in Ok(...) when the function can throw", () => {
    const rust = emitSource(
      contract(
        `
  @persistent ps: Map<Address, P>;
  @instance limit: u32;

  bump(owner: Address, by: u32): u32 {
    if (by > this.limit) {
      throw Error.A;
    }
    return by + 1;
  }
`,
        `${PROFILE}@error\nexport enum Error { A = 1 }\n`,
      ),
    );
    assert.match(rust, /return Ok\(by \+ 1\);/);
  });

  it("emits a plain return when the function cannot throw", () => {
    const rust = emitSource(contract(`\n  twice(x: u32): u32 { return x + x; }\n`));
    assert.match(rust, /return x \+ x;/);
  });

  it("golden file tests/expected/registry.rs matches examples/registry/registry.ts", () => {
    const file = examplePath("registry/registry.ts").pathname;
    const source = readFileSync(file, "utf8");
    const outcome = checkSource(source, file);
    assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
    assert.ok(outcome.ir);
    assert.equal(
      emitRust(outcome.ir).rust,
      readFileSync(new URL("../../tests/expected/registry.rs", import.meta.url), "utf8"),
    );
  });
});
