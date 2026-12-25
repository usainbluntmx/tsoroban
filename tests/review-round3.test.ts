import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildContract } from "../src/compiler/build.js";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { contract, codesOf, diagnosticsOf, examplePath } from "./helpers.js";

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

function exampleSource(name: string): string {
  return readFileSync(examplePath(`${name}/${name}.ts`), "utf8");
}

function emitTestsForRegistry(): string {
  const outcome = checkSource(exampleSource("registry"), "registry.ts");
  assert.ok(outcome.ir);
  return emitTests(outcome.ir);
}

function warningsOf(source: string): { code: string; message: string }[] {
  return diagnosticsOf(source)
    .filter((d) => d.severity === "warning")
    .map((d) => ({ code: d.code, message: d.message }));
}

describe("R1: TSB100 is path-sensitive", () => {
  it("warns when an early return skips requireAuth after an effect", () => {
    const source = `@error
export enum Error { Bad = 1 }
@contract
export class C {
  @instance token: Address;
  @instance owner: Address;
  f(to: Address, x: i128): void {
    if (x > 5n) {
      tokenTransfer(this.token, contractAddress(), to, x);
      return;
    }
    this.owner.requireAuth();
  }
}
`;
    const warnings = warningsOf(source);
    assert.equal(warnings.length, 1, warnings.map((w) => w.code).join(","));
    assert.equal(warnings[0]?.code, "TSB100");
    assert.match(warnings[0]?.message ?? "", /never calls requireAuth\(\) on every path/);
  });

  it("warns on a return inside a switch case and on unreachable auth after return", () => {
    const switchSource = `@contract
export class C {
  @instance token: Address;
  @instance owner: Address;
  @instance mode: Kind;
  run(to: Address, x: i128): void {
    switch (this.mode) {
      case Kind.A:
        tokenTransfer(this.token, contractAddress(), to, x);
        return;
      case Kind.B:
        this.owner.requireAuth();
        return;
    }
  }
}
enum Kind { A, B }
`;
    assert.ok(warningsOf(switchSource).some((w) => w.code === "TSB100"));
    const afterReturn = contract(`
  @instance n: u32;
  @instance owner: Address;
  @public
  g(): void {}
  f(v: u32): void {
    this.n = v;
    return;
    this.owner.requireAuth();
  }
`);
    assert.ok(
      warningsOf(afterReturn).some(
        (w) => w.code === "TSB100" && /runs an effect before requireAuth\(\) on some path/.test(w.message),
      ),
    );
  });

  it("warns on a return inside a loop that skips auth", () => {
    const source = contract(`
  @instance token: Address;
  @instance owner: Address;
  run(to: Address, x: i128, n: u32): void {
    let i: u32 = 0;
    while (i < n) {
      tokenTransfer(this.token, contractAddress(), to, x);
      return;
    }
    this.owner.requireAuth();
  }
`);
    assert.ok(warningsOf(source).some((w) => w.code === "TSB100"));
  });

  it("does not warn for throw before the effect or for a pure early return", () => {
    const source = `@error
export enum Error { Bad = 1 }
@contract
export class C {
  @instance n: u32;
  @instance owner: Address;
  @instance token: Address;
  f(to: Address, x: i128): void {
    if (x < 0n) throw Error.Bad;
    this.owner.requireAuth();
    tokenTransfer(this.token, contractAddress(), to, x);
  }
  @public
  g(x: u32): void {
    if (x == 0) return;
    this.n = x;
  }
}
`;
    assert.deepEqual(warningsOf(source), []);
  });
});

describe("R2: @view is enforced and @public still warns on own funds", () => {
  it("rejects a @view method that writes state or calls tokenTransfer with TSB028", () => {
    assert.deepEqual(
      codesOf(contract("\n  @instance n: u32;\n  @view\n  f(v: u32): void { this.n = v; }\n")),
      ["TSB028"],
    );
    assert.deepEqual(
      codesOf(
        contract(
          "\n  @instance token: Address;\n  @view\n  g(to: Address): void { tokenTransfer(this.token, contractAddress(), to, 1n); }\n",
        ),
      ),
      ["TSB028"],
    );
  });

  it("allows read-only state reads and client calls in @view methods", () => {
    const prelude = "@client\nexport interface Token {\n  // @view\n  balance(owner: Address): i128\n}\n";
    const source = contract(
      `
  @instance token: Address;
  @instance n: u32;
  @view
  peek(owner: Address): i128 {
    const t: Token = clientAt(Token, this.token);
    if (this.n == 0) return 0n;
    return t.balance(owner);
  }
`,
      prelude,
    );
    assert.deepEqual(codesOf(source), []);
    assert.deepEqual(warningsOf(source), []);
  });

  it("rejects combining @view with @public or @constructor", () => {
    assert.ok(codesOf(contract("\n  @view\n  @public\n  f(): void {}\n")).includes("TSB001"));
    assert.ok(codesOf(contract("\n  @view\n  @constructor\n  init(): void {}\n")).includes("TSB001"));
  });

  it("keeps warning for @public methods that move the contract's own funds", () => {
    const source = `@contract
export class C {
  @instance token: Address;
  @instance n: u32;
  @public
  open(v: u32): void {
    this.n = v;
  }
  @public
  drain(to: Address, x: i128): void {
    if (x > 0n) {
      tokenTransfer(this.token, contractAddress(), to, x);
      return;
    }
  }
}
`;
    const warnings = warningsOf(source);
    assert.equal(warnings.length, 1, warnings.map((w) => w.message).join("\n"));
    assert.equal(warnings[0]?.code, "TSB100");
    assert.match(warnings[0]?.message ?? "", /contract's own funds/);
  });
});

describe("R3: TSB101 advisory for authorizing a caller-chosen parameter", () => {
  it("warns when a parameter is authorized and a global scalar is written", () => {
    const diagnostics = diagnosticsOf(
      contract("\n  @instance fee: u32;\n  setFee(who: Address, v: u32): void {\n    who.requireAuth();\n    this.fee = v;\n  }\n"),
    );
    assert.deepEqual(
      diagnostics.map((d) => d.code),
      ["TSB101"],
    );
    assert.match(diagnostics[0]?.message ?? "", /writes global state after authorizing parameter 'who'/);
  });

  it("stays quiet when a Map is written keyed by the authorized address or it is compared with state", () => {
    assert.deepEqual(
      warningsOf(
        contract(
          "\n  @instance total: u32;\n  @persistent m: Map<Address, u32>;\n  reg(who: Address, v: u32): void {\n    who.requireAuth();\n    this.m.set(who, v);\n    this.total = this.total + 1;\n  }\n",
        ),
      ),
      [],
    );
    assert.deepEqual(
      warningsOf(
        contract(
          "\n  @instance owner: Address;\n  @instance fee: u32;\n  setFee(who: Address, v: u32): void {\n    who.requireAuth();\n    if (who != this.owner) throw Error.Bad;\n    this.fee = v;\n  }\n",
          "@error\nexport enum Error { Bad = 1 }\n",
        ),
      ),
      [],
    );
  });

  it("is silenced by @public", () => {
    assert.deepEqual(
      warningsOf(
        contract("\n  @instance fee: u32;\n  @public\n  setFee(who: Address, v: u32): void {\n    who.requireAuth();\n    this.fee = v;\n  }\n"),
      ),
      [],
    );
  });

  it("does not block the TSB100 security gate but fails under --deny-warnings", () => {
    const source = contract(
      "\n  @instance fee: u32;\n  setFee(who: Address, v: u32): void {\n    who.requireAuth();\n    this.fee = v;\n  }\n",
    );
    const securityGate = buildContract(source, "c.ts", {
      outRoot: mkdtempSync(join(tmpdir(), "tsoroban-t101-")),
      runStellar: false,
      denyAuthWarnings: true,
    });
    assert.equal(securityGate.ok, true);
    assert.deepEqual(securityGate.diagnostics.map((d) => d.code), ["TSB101"]);
    const allGate = buildContract(source, "c.ts", {
      outRoot: mkdtempSync(join(tmpdir(), "tsoroban-t101-")),
      runStellar: false,
      denyWarnings: true,
    });
    assert.equal(allGate.ok, false);
    assert.match(allGate.toolOutput ?? "", /refusing to build/);
  });
});

describe("R4: block scoping and unique Rust names", () => {
  it("rejects using a block-local variable after the block", () => {
    const source = contract("\n  f(v: u32): u32 {\n    if (v > 1) { const q: u32 = 5; }\n    return q;\n  }\n");
    assert.deepEqual(codesOf(source), ["TSB002"]);
  });

  it("rejects a for-init or for...of binding used after the loop", () => {
    assert.ok(codesOf(contract("\n  f(): u32 {\n    for (let i: u32 = 0; i < 3; i = i + 1) { }\n    return i;\n  }\n")).includes("TSB002"));
    assert.ok(
      codesOf(
        contract("\n  @instance n: u32;\n  f(values: Vec<u32>): u32 {\n    for (const v of values) { }\n    return v;\n  }\n"),
      ).includes("TSB002"),
    );
  });

  it("accepts sibling declarations with the same name and emits distinct Rust names", () => {
    const source = contract(`
  f(v: u32): u32 {
    if (v > 1) {
      const q: u32 = 5;
      return q;
    } else {
      const q: u32 = 6;
      return q;
    }
  }
`);
    assert.deepEqual(codesOf(source), []);
    const rust = emitSource(source);
    assert.match(rust, /let q: u32 = 5;/);
    assert.match(rust, /let q_2: u32 = 6;/);
    assert.match(rust, /return q;/);
    assert.match(rust, /return q_2;/);
  });

  it("accepts same-named locals in different switch arms", () => {
    const source = contract(
      `
  @view
  pick(k: Kind): u32 {
    switch (k) {
      case Kind.A:
        const v: u32 = 1;
        return v;
      case Kind.B:
        const v: u32 = 2;
        return v;
    }
  }
`,
      "enum Kind { A, B }\n",
    );
    assert.deepEqual(codesOf(source), []);
    const rust = emitSource(source);
    assert.match(rust, /let v: u32 = 1;/);
    assert.match(rust, /let v_2: u32 = 2;/);
  });

  it("keeps non-Copy sibling bindings independent in the clone pass", () => {
    const source = contract(
      `
  @persistent m: Map<Address, u32>;
  @public
  put(a: Address, flag: bool): void {
    if (flag) {
      const owner: Address = a;
      this.m.set(owner, 1);
      this.m.set(owner, 2);
    } else {
      const owner: Address = a;
      this.m.set(owner, 3);
    }
  }
`,
    );
    assert.deepEqual(codesOf(source), []);
    const rust = emitSource(source);
    assert.match(rust, /let owner: Address = /);
    assert.match(rust, /let owner_2: Address = /);
  });
});

describe("R5: remaining Rust name collisions", () => {
  for (const name of ["None", "Some", "Ok", "Err"]) {
    it(`rejects a local named ${name} with TSB026`, () => {
      assert.ok(codesOf(contract(`\n  f(): u32 { const ${name}: u32 = 1; return ${name}; }\n`)).includes("TSB026"));
    });
  }

  it("rejects a variable or parameter named like the contract", () => {
    const local = "@contract\nexport class Widget {\n  @instance n: u32;\n  @public\n  f(): void {\n    const Widget: u32 = 1;\n    this.n = Widget;\n  }\n}\n";
    assert.ok(codesOf(local).includes("TSB026"));
    const param = "@contract\nexport class Widget {\n  @instance n: u32;\n  @public\n  f(Widget: u32): void { this.n = Widget; }\n}\n";
    assert.ok(codesOf(param).includes("TSB026"));
  });

  it("rejects a variable named like a declared type", () => {
    const source = "interface Note { body: string }\n@contract\nexport class C {\n  @instance n: u32;\n  @public\n  f(): void {\n    const Note: u32 = 1;\n    this.n = Note;\n  }\n}\n";
    assert.ok(codesOf(source).includes("TSB026"));
  });

  for (const typeName of ["String", "Symbol", "Address", "Vec", "TokenClient", "IntoVal", "Val"]) {
    it(`rejects a user type named ${typeName}`, () => {
      const source = `interface ${typeName} { n: u32 }\n@contract\nexport class C {\n  @instance n: u32;\n  @public\n  f(): void { this.n = 1; }\n}\n`;
      assert.ok(codesOf(source).includes("TSB002"), typeName);
    });
  }
});

describe("R6: registry score cap and docs", () => {
  it("caps register() at 100 as well as bump()", () => {
    const rust = emitSource(exampleSource("registry"));
    const register = rust.slice(rust.indexOf("pub fn register"), rust.indexOf("pub fn bump"));
    assert.match(register, /let mut capped: u32 = score;/);
    assert.match(register, /if capped > 100 \{/);
    assert.match(register, /capped = 100;/);
    assert.match(register, /score: capped/);
  });

  it("documents @temporary as surviving the transaction until its TTL expires", () => {
    const source = exampleSource("registry");
    assert.match(source, /until its TTL expires \(the entry survives the transaction\)/);
    assert.doesNotMatch(source, /for the rest of the transaction/);
  });

  it("marks read-only token views with @view instead of @public", () => {
    for (const file of ["notes", "vault"]) {
      const source = exampleSource(file);
      assert.doesNotMatch(source, /@public\n\s+(balanceOf|trustedBalance|reportedBalance|tokenBalance)\(/);
      assert.match(source, /@view\n\s+(balanceOf|trustedBalance|reportedBalance|tokenBalance)\(/);
    }
  });
});

describe("N1: contractAddress taint is path-sensitive", () => {
  it("warns when a branch or loop can clear the contractAddress local before tokenTransfer in @public", () => {
    const branch = `@contract
export class C {
  @instance other: Address;
  @public
  drain(c: bool, to: Address, token: Address): void {
    let me: Address = contractAddress();
    if (c) {
      me = this.other;
    }
    tokenTransfer(token, me, to, 1n);
  }
}
`;
    const branchWarnings = warningsOf(branch);
    assert.equal(branchWarnings.length, 1, branchWarnings.map((w) => w.message).join("\n"));
    assert.equal(branchWarnings[0]?.code, "TSB100");
    assert.match(branchWarnings[0]?.message ?? "", /contract's own funds/);
    const loop = branch.replace("if (c) {\n      me = this.other;\n    }", "while (c) {\n      me = this.other;\n    }");
    assert.ok(warningsOf(loop).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
  });

  it("warns when a branch can add contractAddress() to a local", () => {
    const source = `@contract
export class C {
  @instance other: Address;
  @public
  drain(c: bool, to: Address, token: Address): void {
    let me: Address = this.other;
    if (c) {
      me = contractAddress();
    }
    tokenTransfer(token, me, to, 1n);
  }
}
`;
    assert.ok(warningsOf(source).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
  });

  it("warns when the origin is a parameter (the caller can pass contractAddress())", () => {
    const source = `@contract
export class C {
  @public
  drain(from: Address, to: Address, token: Address): void {
    tokenTransfer(token, from, to, 1n);
  }
}
`;
    assert.ok(warningsOf(source).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
  });

  it("does not warn when a guard rejects contractAddress() as the origin", () => {
    const source = `@error
export enum Error { Bad = 1 }
@contract
export class C {
  @public
  drain(from: Address, to: Address, token: Address): void {
    if (from == contractAddress()) throw Error.Bad;
    tokenTransfer(token, from, to, 1n);
  }
}
`;
    assert.deepEqual(warningsOf(source), []);
  });
});

describe("N3: TSB100 message names the failing path kind", () => {
  it("says the effect runs before requireAuth() for straight-line code", () => {
    const diagnostics = diagnosticsOf(
      contract(
        "\n  @instance count: u32;\n  @instance owner: Address;\n  bump(): void {\n    this.count = this.count + 1;\n    this.owner.requireAuth();\n  }\n",
      ),
    ).filter((d) => d.code === "TSB100");
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0]?.message ?? "", /runs an effect before requireAuth\(\) on some path/);
    assert.doesNotMatch(diagnostics[0]?.message ?? "", /inside a branch or after an early return/);
  });
});

describe("N2 / N5: docs and scripts", () => {
  it("documents @view as a local promise, not absence of external effects", () => {
    for (const file of ["docs/language.md", "docs/security.md"]) {
      const text = readFileSync(join(process.cwd(), file), "utf8");
      assert.match(text, /local promise|read-only \*\*local\*\*|guarantees this contract's storage and funds only/);
      assert.match(text, /not .*no external effects|does \*\*not\*\* mean "free of external\s+effects"/i);
    }
  });

  it("keeps stderr visible in scripts/deploy-examples.sh result reads", () => {
    const script = readFileSync(join(process.cwd(), "scripts/deploy-examples.sh"), "utf8");
    assert.doesNotMatch(script, /2>\/dev\/null/);
  });
});

describe("P2-5: generated Rust tests assert missing authorization", () => {
  it("emits a no-mock auth rejection test for methods whose first statement is requireAuth()", () => {
    const tests = emitTestsForRegistry();
    const start = tests.indexOf("fn register_without_auth_is_rejected()");
    assert.ok(start >= 0, "missing auth rejection test");
    const end = tests.indexOf("\n}", start);
    const block = tests.slice(start, end);
    assert.match(block, /Env::default\(\)/);
    assert.match(block, /assert!\(matches!\(result, Err\(Err\(_\)\)\), "register must require authorization"\)/);
    assert.doesNotMatch(block, /env\.mock_all_auths\(\)/);
  });
});
