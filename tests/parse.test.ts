import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "../src/compiler/parse.js";
import { examplePath } from "./helpers.js";

function parseExample(name: string) {
  const source = readFileSync(examplePath(name), "utf8");
  return parse(source, name);
}

function parseSource(source: string) {
  return parse(source, "test.ts");
}

describe("parse: examples", () => {
  it("parses the counter example without diagnostics", () => {
    const { ast, diagnostics } = parseExample("counter/counter.ts");
    assert.deepEqual(diagnostics, []);
    assert.ok(ast.contract);
    assert.equal(ast.contract.name, "Counter");
    assert.deepEqual(
      ast.contract.fields.map((field) => `${field.durability}:${field.name}`),
      ["instance:count"],
    );
    assert.deepEqual(
      ast.contract.methods.map((method) => method.name),
      ["increment", "value"],
    );
  });

  it("parses the token example without diagnostics", () => {
    const { ast, diagnostics } = parseExample("token/token.ts");
    assert.deepEqual(diagnostics, []);
    assert.ok(ast.contract);
    assert.equal(ast.contract.name, "Token");
    assert.equal(ast.errorEnums.length, 1);
    assert.equal(ast.errorEnums[0]?.name, "Error");
    assert.deepEqual(
      ast.errorEnums[0]?.variants.map((variant) => [variant.name, variant.value]),
      [
        ["InvalidAmount", 1],
        ["InsufficientBalance", 2],
      ],
    );
    assert.deepEqual(
      ast.events.map((event) => event.name),
      ["Mint", "Transfer"],
    );
    assert.deepEqual(
      ast.contract.fields.map((field) => `${field.durability}:${field.name}`),
      [
        "instance:admin",
        "instance:decimals",
        "instance:name",
        "instance:symbol",
        "persistent:balances",
      ],
    );
    const balances = ast.contract.fields[4];
    assert.equal(balances?.type.name, "Map");
    assert.deepEqual(
      balances?.type.args.map((arg) => arg.name),
      ["Address", "i128"],
    );
    assert.deepEqual(
      ast.contract.methods.map((method) => [method.name, method.isConstructor]),
      [
        ["init", true],
        ["mint", false],
        ["balance", false],
        ["transfer", false],
      ],
    );
  });

  it("parses the escrow example without diagnostics", () => {
    const { ast, diagnostics } = parseExample("escrow/escrow.ts");
    assert.deepEqual(diagnostics, []);
    assert.ok(ast.contract);
    assert.equal(ast.contract.name, "Escrow");
    assert.deepEqual(
      ast.events.map((event) => event.name),
      ["Funded", "Released", "Refunded"],
    );
    assert.deepEqual(
      ast.contract.methods.map((method) => method.name),
      ["init", "fund", "release", "refund"],
    );
    assert.equal(ast.contract.methods[0]?.params.length, 5);
  });
});

describe("parse: supported statements and expressions", () => {
  it("builds the statement tree for a method body", () => {
    const { ast, diagnostics } = parseSource(`
@contract
export class C {
  @instance x: u32;
  bump(n: u32): u32 {
    let i: u32 = 0;
    while (i < n) {
      this.x = this.x + 1;
      i = i + 1;
    }
    if (this.x > 10) {
      return 10;
    } else {
      return this.x;
    }
  }
}`);
    assert.deepEqual(diagnostics, []);
    const method = ast.contract?.methods[0];
    assert.ok(method);
    assert.deepEqual(
      method.body.map((stmt) => stmt.kind),
      ["var", "while", "if"],
    );
    const whileStmt = method.body[1];
    assert.equal(whileStmt?.kind, "while");
    if (whileStmt?.kind === "while") {
      assert.equal(whileStmt.body.length, 2);
      assert.equal(whileStmt.body[1]?.kind, "assign");
    }
    const ifStmt = method.body[2];
    if (ifStmt?.kind === "if") {
      assert.equal(ifStmt.then[0]?.kind, "return");
      assert.equal(ifStmt.else?.[0]?.kind, "return");
    }
  });

  it("parses object literals and shorthand properties in emit", () => {
    const { ast, diagnostics } = parseSource(`
@event
export interface Moved { to: Address; amount: i128 }
@contract
export class C {
  @instance owner: Address;
  move(to: Address, amount: i128): void {
    emit(Moved, { to, amount: amount });
  }
}`);
    assert.deepEqual(diagnostics, []);
    const method = ast.contract?.methods[0];
    const stmt = method?.body[0];
    assert.equal(stmt?.kind, "expr");
    if (stmt?.kind === "expr" && stmt.expr.kind === "call") {
      const object = stmt.expr.args[1];
      assert.equal(object?.kind, "object");
      if (object?.kind === "object") {
        assert.deepEqual(
          object.props.map((prop) => prop.name),
          ["to", "amount"],
        );
        assert.equal(object.props[0]?.value.kind, "ident");
      }
    }
  });
});

describe("parse: rejections (TSB001 / TSB004 / TSB006 / TSB010)", () => {
  const cases: [string, string, string][] = [
    ["imports", 'import { x } from "y";\n@contract\nexport class C {}', "TSB001"],
    ["arrow functions", "const f = () => 1;", "TSB001"],
    ["for loop without an update", "@contract\nexport class C { f(): void { for (let i: u32 = 0; i < 3; ) {} } }", "TSB001"],
    ["for loop with an i++ update", "@contract\nexport class C { f(): void { for (let i: u32 = 0; i < 3; i++) {} } }", "TSB001"],
    ["a labelled loop", "@contract\nexport class C { f(): void { outer: for (let i: u32 = 0; i < 3; i = i + 1) { break; } } }", "TSB001"],
    ["try/catch", "@contract\nexport class C { f(): void { try { } catch { } } }", "TSB001"],
    ["a template literal", "@contract\nexport class C { f(): string { return `x`; } }", "TSB001"],
    ["constructor keyword", "@contract\nexport class C { constructor() {} }", "TSB001"],
    ["class without @contract", "export class C { @instance x: u32; }", "TSB001"],
    ["method without return type", "@contract\nexport class C { f(x: u32) { } }", "TSB004"],
    ["parameter without type", "@contract\nexport class C { f(x): void { } }", "TSB004"],
    ["optional parameter", "@contract\nexport class C { f(x?: u32): void { } }", "TSB001"],
    ["field initializer", "@contract\nexport class C { @instance x: u32 = 0; }", "TSB001"],
    ["field without storage decorator", "@contract\nexport class C { x: u32; }", "TSB001"],
    ["two storage decorators", "@contract\nexport class C { @instance @persistent x: u32; }", "TSB001"],
    ["generic method", "@contract\nexport class C { f<T>(x: u32): void { } }", "TSB001"],
    ["static method", "@contract\nexport class C { static f(): void { } }", "TSB001"],
    ["private method", "@contract\nexport class C { private f(): void { } }", "TSB001"],
    ["type alias", "type Amount = i128;\n@contract\nexport class C {}", "TSB001"],
    ["enum variant with a value", "enum Color { Red = 1 }\n@contract\nexport class C {}", "TSB018"],
    ["enum with an unsupported decorator", "@status enum Color { Red }\n@contract\nexport class C {}", "TSB001"],
    ["interface without event is a struct but method members are rejected", "@contract\nexport class C {}\ninterface S { f(): void }", "TSB001"],
    ["throw of something that is not Error.X", "@contract\nexport class C { f(): void { throw 1; } }", "TSB006"],
  ];

  for (const [name, source, code] of cases) {
    it(`rejects ${name} with ${code}`, () => {
      const { diagnostics } = parseSource(source);
      assert.ok(
        diagnostics.some((d) => d.code === code),
        `expected ${code}, got ${JSON.stringify(diagnostics.map((d) => d.code))}`,
      );
    });
  }

  it("rejects a second @contract class with TSB010", () => {
    const { diagnostics } = parseSource(`
@contract
export class A { @instance x: u32; }
@contract
export class B { @instance y: u32; }
`);
    assert.ok(diagnostics.some((d) => d.code === "TSB010"));
  });

  it("reports the type name for floating point annotations", () => {
    const { diagnostics } = parseSource("@contract\nexport class C { @instance x: number; }");
    const diagnostic = diagnostics.find((d) => d.code === "TSB003");
    assert.ok(diagnostic);
    assert.match(diagnostic.message, /floating point is not supported/);
  });
});
