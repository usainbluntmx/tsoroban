import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { codesOf, contract, diagnosticsOf, examplePath } from "./helpers.js";

const ERROR_PRELUDE = "@error\nexport enum Error { A = 1, B = 2 }\n";

function expectCode(name: string, source: string, code: string): void {
  it(`${name} → ${code}`, () => {
    const codes = codesOf(source);
    assert.ok(
      codes.includes(code),
      `expected ${code}, got ${JSON.stringify(codes)}`,
    );
  });
}

describe("validate: clean contracts", () => {
  it("accepts a minimal contract", () => {
    const source = contract(`
  @instance x: u32;
  get(): u32 { return this.x; }
  @public
  set(x: u32): void { this.x = x; }
`);
    assert.deepEqual(codesOf(source), []);
  });

  it("accepts a Map with get/set/has and ?? defaults", () => {
    const source = contract(`
  @persistent balances: Map<Address, i128>;
  balance(owner: Address): i128 { return this.balances.get(owner) ?? 0n; }
  has(owner: Address): bool { return this.balances.has(owner); }
  credit(to: Address, amount: i128): void { to.requireAuth(); this.balances.set(to, (this.balances.get(to) ?? 0n) + amount); }
`);
    assert.deepEqual(codesOf(source), []);
  });

  for (const example of [
    "counter/counter.ts",
    "token/token.ts",
    "escrow/escrow.ts",
    "registry/registry.ts",
    "order/order.ts",
    "vault/vault.ts",
    "notes/notes.ts",
    "board/board.ts",
    "staking/staking.ts",
    "sep41/sep41.ts",
  ]) {
    it(`accepts examples/${example}`, () => {
      const source = readFileSync(examplePath(example), "utf8");
      assert.deepEqual(codesOf(source, example), []);
    });
  }
});

describe("validate: types and literals", () => {
  expectCode("unknown type", contract("  @instance a: Foo;"), "TSB002");
  expectCode("floating point type", contract("  @instance a: number;"), "TSB003");
  expectCode("decimal literal", contract("  f(): i128 { return 1.5; }"), "TSB003");
  expectCode("plain literal for i128", contract("  f(): i128 { return 5; }"), "TSB003");
  expectCode("bigint literal for u32", contract("  f(): u32 { return 5n; }"), "TSB003");
  expectCode(
    "mixing u32 and i128",
    contract("  @instance x: u32;\n  f(y: i128): void { this.x = y; }"),
    "TSB003",
  );
  expectCode(
    "arithmetic type mismatch",
    contract("  f(y: i128): i128 { return y + 1; }"),
    "TSB003",
  );
  expectCode("u32 literal out of range", contract("  f(): u32 { return 4294967296; }"), "TSB003");
  expectCode("negative u32", contract("  f(): u32 { return -1; }"), "TSB003");
  expectCode("void parameter", contract("  f(x: void): void { }"), "TSB002");
  expectCode("unknown identifier", contract("  f(): u32 { return nope; }"), "TSB002");
  expectCode("unknown function", contract("  f(): void { nope(); }"), "TSB002");
});

describe("validate: declarations and names", () => {
  expectCode(
    "state field name too long",
    contract(`  @instance ${"a".repeat(31)}: u32;`),
    "TSB005",
  );
  expectCode(
    "method name too long",
    contract(`  ${"a".repeat(31)}(): void { }`),
    "TSB005",
  );
  expectCode(
    "event field name too long",
    contract(
      "  f(): void { }",
      `@event\nexport interface E { ${"a".repeat(31)}: u32 }\n`,
    ),
    "TSB005",
  );
  expectCode("duplicate state field", contract("  @instance x: u32;\n  @instance x: u32;"), "TSB015");
  expectCode("duplicate method", contract("  f(): void { }\n  f(): void { }"), "TSB015");
  expectCode("duplicate parameter", contract("  f(x: u32, x: u32): void { }"), "TSB015");
  expectCode(
    "duplicate local",
    contract("  f(): void { const a: u32 = 1; const a: u32 = 2; }"),
    "TSB015",
  );
  expectCode(
    "two constructors",
    contract("  @constructor init(): void { }\n  @constructor init2(): void { }"),
    "TSB015",
  );
  expectCode(
    "duplicate event and struct names",
    "interface T { a: u32 }\n@event\nexport interface T { a: u32 }\n" + contract("  f(): void { }"),
    "TSB015",
  );
  expectCode(
    "reserved type name",
    "interface Option { a: u32 }\n" + contract("  f(): void { }"),
    "TSB002",
  );
  expectCode(
    "recursive struct field",
    "interface S { s: S }\n" + contract("  f(): void { }"),
    "TSB002",
  );
  expectCode(
    "struct field of unknown type",
    "interface S { a: Foo }\n" + contract("  f(): void { }"),
    "TSB002",
  );
  expectCode(
    "Map inside a struct",
    "interface S { m: Map<Address, i128> }\n" + contract("  f(): void { }"),
    "TSB007",
  );
});

describe("validate: errors and throw", () => {
  expectCode(
    "missing @contract class",
    "@error\nexport enum Error { A = 1 }\n",
    "TSB010",
  );
  expectCode(
    "throw of unknown variant",
    contract("  f(): void { throw Error.Nope; }", ERROR_PRELUDE),
    "TSB006",
  );
  expectCode("throw without an @error enum", contract("  f(): void { throw Error.A; }"), "TSB006");
  expectCode(
    "@error enum not named Error",
    contract("  f(): void { throw Error.A; }", "@error\nexport enum Err { A = 1 }\n"),
    "TSB006",
  );
  expectCode(
    "error variant without value",
    contract("  f(): void { }", "@error\nexport enum Error { A }\n"),
    "TSB016",
  );
  expectCode(
    "error variant value zero",
    contract("  f(): void { }", "@error\nexport enum Error { A = 0 }\n"),
    "TSB016",
  );
  expectCode(
    "duplicate error value",
    contract("  f(): void { }", "@error\nexport enum Error { A = 1, B = 1 }\n"),
    "TSB016",
  );
  expectCode(
    "duplicate error variant name",
    contract("  f(): void { }", "@error\nexport enum Error { A = 1, A = 2 }\n"),
    "TSB015",
  );
  expectCode(
    "throw in constructor",
    contract("  @constructor init(): void { throw Error.A; }", ERROR_PRELUDE),
    "TSB013",
  );
  expectCode(
    "requireAuth in constructor",
    contract("  @constructor init(a: Address): void { a.requireAuth(); }", ERROR_PRELUDE),
    "TSB013",
  );
  expectCode(
    "state read in constructor",
    contract(
      "  @instance x: u32;\n  @constructor init(): void { const y: u32 = this.x; }",
      ERROR_PRELUDE,
    ),
    "TSB014",
  );
});

describe("validate: storage", () => {
  expectCode(
    "Map on @instance",
    contract("  @instance m: Map<Address, i128>;\n  f(): void { }"),
    "TSB007",
  );
  expectCode(
    "Map on @temporary",
    contract("  @temporary m: Map<Address, i128>;\n  f(): void { }"),
    "TSB007",
  );
  expectCode(
    "Map with a struct key that has a Vec field",
    "interface K { a: Vec<u32> }\n" +
      contract("  @persistent m: Map<K, i128>;\n  f(): void { }"),
    "TSB007",
  );
  expectCode(
    "Map with one type argument",
    contract("  @persistent m: Map<Address>;\n  f(): void { }"),
    "TSB007",
  );
  expectCode(
    "Map as a parameter",
    contract("  f(m: Map<Address, i128>): void { }"),
    "TSB007",
  );
  expectCode(
    "Map as a return type",
    contract("  f(): Map<Address, i128> { }"),
    "TSB007",
  );
  expectCode(
    "direct assignment to a Map field",
    contract(
      "  @persistent m: Map<Address, i128>;\n  f(): void { this.m = this.m; }",
    ),
    "TSB009",
  );
  expectCode(
    "direct read of a Map field",
    contract(
      "  @persistent m: Map<Address, i128>;\n  f(k: Address): i128 { return this.m; }",
    ),
    "TSB009",
  );
  expectCode(
    "unknown Map method",
    contract(
      "  @persistent m: Map<Address, i128>;\n  f(k: Address): bool { return this.m.delete(k); }",
    ),
    "TSB009",
  );
  expectCode(
    "Map.set with a wrong value type",
    contract(
      "  @persistent m: Map<Address, i128>;\n  f(k: Address): void { this.m.set(k, 5); }",
    ),
    "TSB003",
  );
  expectCode(
    "unknown state field read",
    contract("  f(): u32 { return this.nope; }"),
    "TSB002",
  );
  expectCode(
    "unknown state field write",
    contract("  f(): void { this.nope = 1; }"),
    "TSB002",
  );
});

describe("validate: auth and call rules", () => {
  expectCode(
    "requireAuth on a non-Address",
    contract("  f(x: u32): void { x.requireAuth(); }"),
    "TSB008",
  );
  expectCode(
    "requireAuth with arguments",
    contract("  f(x: Address): void { x.requireAuth(1); }"),
    "TSB009",
  );
  expectCode(
    "unsupported method call",
    contract("  f(x: Address): void { x.transfer(); }"),
    "TSB009",
  );
  expectCode("tokenTransfer arity", contract("  f(): void { tokenTransfer(); }"), "TSB009");
  expectCode("now with arguments", contract("  f(): u64 { return now(1); }"), "TSB009");
  expectCode("contractAddress with arguments", contract("  f(): Address { return contractAddress(1); }"), "TSB009");
});

describe("validate: ?? and option handling", () => {
  expectCode(
    "Map.get used without ??",
    contract(
      "  @persistent m: Map<Address, i128>;\n  f(k: Address): i128 { return this.m.get(k); }",
    ),
    "TSB011",
  );
  expectCode(
    "?? on a non-optional value",
    contract("  f(x: u32): u32 { return x ?? 1; }"),
    "TSB011",
  );
  expectCode(
    "?? with a mismatched default",
    contract(
      "  @persistent m: Map<Address, i128>;\n  f(k: Address): i128 { return this.m.get(k) ?? 1; }",
    ),
    "TSB003",
  );
});

describe("validate: emit", () => {
  const prelude = "@event\nexport interface Mint { to: Address; amount: i128 }\n";
  expectCode(
    "emit with a missing field",
    contract("  f(to: Address): void { emit(Mint, { to: to }); }", prelude),
    "TSB012",
  );
  expectCode(
    "emit with an extra field",
    contract(
      "  f(to: Address): void { emit(Mint, { to: to, amount: 1n, extra: 1n }); }",
      prelude,
    ),
    "TSB012",
  );
  expectCode(
    "emit with a wrong field type",
    contract("  f(to: Address): void { emit(Mint, { to: to, amount: 5 }); }", prelude),
    "TSB012",
  );
  expectCode(
    "emit with an unknown event",
    contract("  f(): void { emit(Nope, { }); }", prelude),
    "TSB012",
  );
  expectCode(
    "emit with a non-object payload",
    contract("  f(to: Address): void { emit(Mint, to); }", prelude),
    "TSB012",
  );
  expectCode(
    "emit with one argument",
    contract("  f(to: Address): void { emit(Mint); }", prelude),
    "TSB012",
  );
  expectCode(
    "emit with a duplicate field",
    contract(
      "  f(to: Address): void { emit(Mint, { to: to, to: to, amount: 1n }); }",
      prelude,
    ),
    "TSB012",
  );
});

describe("validate: statements and control flow", () => {
  expectCode("return value in a void method", contract("  f(): void { return 1; }"), "TSB003");
  expectCode("bare return in a value method", contract("  f(): u32 { return; }"), "TSB003");
  expectCode("if condition of type u32", contract("  f(x: u32): void { if (x) { } }"), "TSB003");
  expectCode("while condition of type u32", contract("  f(x: u32): void { while (x) { } }"), "TSB003");
  expectCode("logical operator on integers", contract("  f(x: u32): bool { return x && true; }"), "TSB003");
  expectCode(
    "assigning to a const local",
    contract("  f(): void { const a: u32 = 1; a = 2; }"),
    "TSB001",
  );
  expectCode(
    "assigning to an unknown local",
    contract("  f(): void { nope = 1; }"),
    "TSB002",
  );
  expectCode(
    "initializer type mismatch",
    contract("  f(): void { const a: i128 = 1; }"),
    "TSB003",
  );
  expectCode(
    "comparing structs",
    "interface S { a: u32 }\n" + contract("  f(s: S, t: S): bool { return s === t; }"),
    "TSB003",
  );
});

describe("validate: TSB100 warning", () => {
  it("warns when a state-writing method takes an Address and never calls requireAuth", () => {
    const diagnostics = diagnosticsOf(
      contract("  @instance x: u32;\n  f(a: Address): void { this.x = 1; }"),
    );
    assert.deepEqual(
      diagnostics.map((d) => [d.code, d.severity]),
      [["TSB100", "warning"]],
    );
    assert.match(diagnostics[0]?.message ?? "", /never calls requireAuth/);
  });

  it("warns when a state-writing method has no Address parameter at all", () => {
    const diagnostics = diagnosticsOf(
      contract("  @instance x: u32;\n  setFee(fee: u32): void { this.x = fee; }"),
    );
    assert.deepEqual(
      diagnostics.map((d) => [d.code, d.severity]),
      [["TSB100", "warning"]],
    );
    assert.match(diagnostics[0]?.message ?? "", /writes state but never calls requireAuth/);
  });

  it("warns when tokenTransfer moves the contract's own funds without requireAuth", () => {
    const diagnostics = diagnosticsOf(
      contract(
        "  @instance token: Address;\n  drain(to: Address, amount: i128): void { tokenTransfer(this.token, contractAddress(), to, amount); }",
      ),
    );
    assert.deepEqual(
      diagnostics.map((d) => [d.code, d.severity]),
      [["TSB100", "warning"]],
    );
    assert.match(diagnostics[0]?.message ?? "", /contract's own funds/);
  });

  it("warns when a client call or tryCall happens without requireAuth", () => {
    const prelude = "@client\nexport interface Token { balance(owner: Address): i128 }\n";
    const diagnostics = diagnosticsOf(
      contract(
        `
  @instance token: Address;
  peek(owner: Address): i128 {
    const t: Token = clientAt(Token, this.token);
    return t.balance(owner);
  }
`,
        prelude,
      ),
    );
    assert.deepEqual(
      diagnostics.map((d) => [d.code, d.severity]),
      [["TSB100", "warning"]],
    );
    assert.match(diagnostics[0]?.message ?? "", /own funds|calls another contract/);
  });

  it("warns when requireAuth only runs inside a branch", () => {
    const diagnostics = diagnosticsOf(
      contract(
        "  @persistent m: Map<Address, u32>;\n  f(a: Address, bypass: bool): void { if (bypass) { this.m.set(a, 1); } else { a.requireAuth(); this.m.set(a, 1); } }",
      ),
    );
    assert.deepEqual(
      diagnostics.map((d) => [d.code, d.severity]),
      [["TSB100", "warning"]],
    );
    assert.match(diagnostics[0]?.message ?? "", /only calls requireAuth\(\) inside a branch/);
  });

  it("does not warn when every branch of an if/else authorizes", () => {
    assert.deepEqual(
      diagnosticsOf(
        contract(
          "  @persistent m: Map<Address, u32>;\n  f(a: Address, b: Address, early: bool): void { if (early) { a.requireAuth(); } else { b.requireAuth(); } this.m.set(a, 1); }",
        ),
      ),
      [],
    );
  });

  it("does not warn when the method calls requireAuth at the top level", () => {
    assert.deepEqual(
      diagnosticsOf(
        contract("  @persistent m: Map<Address, u32>;\n  f(a: Address): void { a.requireAuth(); this.m.set(a, 1); }"),
      ),
      [],
    );
  });

  it("is silenced by @public", () => {
    assert.deepEqual(
      diagnosticsOf(
        contract("  @instance x: u32;\n  @public\n  bump(): void { this.x = 1; }"),
      ),
      [],
    );
  });

  it("does not warn on read-only methods", () => {
    assert.deepEqual(
      diagnosticsOf(
        contract(
          "  @persistent m: Map<Address, i128>;\n  f(a: Address): i128 { return this.m.get(a) ?? 0n; }",
        ),
      ),
      [],
    );
  });
});

describe("validate: diagnostic shape", () => {
  it("carries file, line, column, code, severity and message", () => {
    const diagnostics = diagnosticsOf(
      contract("  @instance a: Foo;"),
      "examples/x.ts",
    );
    assert.equal(diagnostics.length, 1);
    const diagnostic = diagnostics[0];
    assert.ok(diagnostic);
    assert.equal(diagnostic.file, "examples/x.ts");
    assert.equal(diagnostic.code, "TSB002");
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.line, 3);
    assert.ok(diagnostic.col >= 1);
    assert.match(diagnostic.message, /unknown type 'Foo'/);
  });
});
