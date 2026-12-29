import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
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

const TOKEN_CLIENT = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  // @view
  balance(owner: Address): i128;
}
`;

describe("S1: Vec receivers with repeated names use the right Rust local", () => {
  it("emits the resolved name for sibling Vec declarations", () => {
    const source = contract(`
  @public
  route(xs: Vec<u32>, ys: Vec<u32>, v: u32): u32 {
    if (v > 1) {
      const q: Vec<u32> = xs;
      return q.len();
    } else {
      const q: Vec<u32> = ys;
      return q.len();
    }
  }

  @public
  shadow(xs: Vec<u32>, ys: Vec<u32>, v: u32): u32 {
    if (v > 1) {
      const q: u32 = 1;
      return q;
    }
    const q: Vec<u32> = xs;
    const q_2: Vec<u32> = ys;
    return q_2.len();
  }

  @public
  mutate(a: Vec<u32>, b: Vec<u32>, v: u32): u32 {
    if (v > 1) {
      let q: Vec<u32> = a;
      q.push(1);
      return q.len();
    } else {
      let q: Vec<u32> = b;
      q.push(2);
      return q.len();
    }
  }
`);
    assert.deepEqual(warningsOf(source), []);
    const rust = emitSource(source);
    assert.match(rust, /return q\.len\(\);/);
    assert.match(rust, /let q_2: Vec<u32> = xs;/);
    assert.match(rust, /return q_2\.len\(\);/);
    // shadow(): q (u32), q_2 (Vec xs), q_2_2 (Vec ys); the TS local q_2 must resolve to q_2_2.
    const shadow = rust.slice(rust.indexOf("pub fn shadow"), rust.indexOf("pub fn mutate"));
    assert.match(shadow, /let q_2: Vec<u32> = xs;/);
    assert.match(shadow, /let q_2_2: Vec<u32> = ys;/);
    assert.match(shadow, /return q_2_2\.len\(\);/);
    assert.doesNotMatch(shadow, /return q_2\.len\(\);/);
    assert.match(rust, /q_2\.push_back\(2\);/);
  });
});

describe("S2: @view and @public cover @client calls and unknown fund origins", () => {
  it("rejects a @view method calling an unmarked @client method (directly or via tryCall)", () => {
    const direct = contract(
      `
  @instance token: Address;
  @view
  drain(to: Address, x: i128): void {
    const t: Token = clientAt(Token, this.token);
    t.transfer(contractAddress(), to, x);
  }
`,
      TOKEN_CLIENT,
    );
    const directDiagnostics = diagnosticsOf(direct);
    assert.ok(directDiagnostics.some((d) => d.code === "TSB028" && /not marked @view/.test(d.message)));
    const viaTry = contract(
      `
  @instance token: Address;
  @view
  drain(to: Address, x: i128): void {
    const t: Token = clientAt(Token, this.token);
    const res: Result<void> = tryCall(t.transfer(contractAddress(), to, x));
  }
`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(viaTry).includes("TSB028"));
  });

  it("allows @client methods marked @view inside @view, even with contractAddress()", () => {
    const source = contract(
      `
  @instance token: Address;
  @view
  bal(): i128 {
    const t: Token = clientAt(Token, this.token);
    return t.balance(contractAddress());
  }
`,
      TOKEN_CLIENT,
    );
    assert.deepEqual(codesOf(source), []);
    assert.deepEqual(warningsOf(source), []);
  });

  it("accepts a /** @view */ doc comment marker on client methods too", () => {
    const prelude = `@client
export interface Token {
  /** @view */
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
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects an unmarked client call inside @view even without contractAddress()", () => {
    const source = contract(
      `
  @instance token: Address;
  @view
  poke(to: Address): void {
    const t: Token = clientAt(Token, this.token);
    t.transfer(to, to, 1n);
  }
`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(source).includes("TSB028"));
  });

  it("warns TSB100 own funds when @public passes contractAddress() to a @client call", () => {
    const source = contract(
      `
  @instance token: Address;
  @public
  drain(to: Address, x: i128): void {
    const t: Token = clientAt(Token, this.token);
    t.transfer(contractAddress(), to, x);
  }
`,
      TOKEN_CLIENT,
    );
    const warnings = warningsOf(source);
    assert.equal(warnings.length, 1, warnings.map((w) => w.message).join("\n"));
    assert.equal(warnings[0]?.code, "TSB100");
    assert.match(warnings[0]?.message ?? "", /contract's own funds/);
  });

  it("warns TSB100 own funds for @public tryCall(client.transfer(contractAddress(), ...))", () => {
    const source = contract(
      `
  @instance token: Address;
  @public
  drain(to: Address, x: i128): void {
    const t: Token = clientAt(Token, this.token);
    const res: Result<void> = tryCall(t.transfer(contractAddress(), to, x));
  }
`,
      TOKEN_CLIENT,
    );
    const warnings = warningsOf(source);
    assert.equal(warnings.length, 1, warnings.map((w) => w.message).join("\n"));
    assert.equal(warnings[0]?.code, "TSB100");
    assert.match(warnings[0]?.message ?? "", /contract's own funds/);
  });

  it("warns TSB100 own funds when @public passes an Address parameter to a @client call", () => {
    const source = contract(
      `
  @instance token: Address;
  @public
  forward(from: Address, to: Address, x: i128): void {
    const t: Token = clientAt(Token, this.token);
    t.transfer(from, to, x);
  }
`,
      TOKEN_CLIENT,
    );
    const warnings = warningsOf(source);
    assert.equal(warnings.length, 1, warnings.map((w) => w.message).join("\n"));
    assert.equal(warnings[0]?.code, "TSB100");
    assert.match(warnings[0]?.message ?? "", /contract's own funds/);
  });

  it("does not warn TSB100 for numeric arguments passed to a client call", () => {
    const prelude = `@client
export interface Poke {
  poke(n: u32): void;
}
`;
    const source = contract(
      `
  @instance n: u32;
  @public
  touch(): void {
    const p: Poke = clientAt(Poke, this.owner);
    p.poke(this.n);
  }
`,
      prelude,
    ).replace("this.owner", "this.owner");
    // Poke.poke is not a view, but its only argument is a u32 state field: no own funds.
    assert.deepEqual(warningsOf(source), []);
  });

  it("treats struct fields, Vec elements and state fields as unknown fund origins", () => {
    const structCase = contract(
      `
  @instance token: Address;
  @public
  drain(h: Holder, to: Address): void {
    tokenTransfer(this.token, h.a, to, 1n);
  }
`,
      "interface Holder { a: Address }\n",
    );
    assert.ok(warningsOf(structCase).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
    const vecCase = contract(`
  @instance token: Address;
  @public
  drain(xs: Vec<Address>, to: Address): void {
    const from: Address = xs.get(0) ?? to;
    tokenTransfer(this.token, from, to, 1n);
  }
`);
    assert.ok(warningsOf(vecCase).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
    const stateCase = contract(`
  @instance token: Address;
  @instance owner: Address;
  @public
  drain(to: Address): void {
    tokenTransfer(this.token, this.owner, to, 1n);
  }
`);
    assert.ok(warningsOf(stateCase).some((w) => w.code === "TSB100" && /contract's own funds/.test(w.message)));
  });
});

describe("S3: generated auth tests reject contract errors as authorization", () => {
  it("asserts the host error shape (matches Err(Err(_))) in every missing-auth test", () => {
    for (const name of ["token", "escrow", "registry", "order", "vault", "notes", "board", "staking", "sep41"]) {
      const file = examplePath(`${name}/${name}.ts`);
      const outcome = checkSource(readFileSync(file, "utf8"), `${name}.ts`);
      assert.ok(outcome.ir);
      const tests = emitTests(outcome.ir);
      const blocks = tests.match(/fn \w+_without_auth_is_rejected\(\) \{[\s\S]*?\n\}/g) ?? [];
      assert.ok(blocks.length > 0, name);
      for (const block of blocks) {
        assert.match(block, /assert!\(matches!\(result, Err\(Err\(_\)\)\), "\w+ must require authorization"\)/);
        assert.doesNotMatch(block, /assert!\(result\.is_err\(\)/);
        assert.doesNotMatch(block, /env\.mock_all_auths\(\)/);
      }
    }
  });
});

describe("S4: contractAddress analysis stays linear", () => {
  it("checks a method with 25 tainting ifs quickly and still warns", () => {
    let body = "";
    for (let i = 0; i < 25; i += 1) {
      body += `    if (x > ${i}) { const v${i}: Address = contractAddress(); }\n`;
    }
    const source = `@contract
export class Many {
  @instance token: Address;
  @public
  drain(to: Address, x: u32): void {
${body}    tokenTransfer(this.token, contractAddress(), to, 1n);
  }
}
`;
    const started = Date.now();
    const diagnostics = diagnosticsOf(source);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `check took ${elapsed} ms`);
    assert.ok(diagnostics.some((d) => d.code === "TSB100" && /contract's own funds/.test(d.message)));
  });
});

describe("S5: repository hygiene", () => {
  it("does not ship one-off edit scripts in the repository root", () => {
    assert.equal(existsSync(join(process.cwd(), ".w1.py")), false);
  });
});

describe("S6: TSB101 recognizes real guards and state aliases", () => {
  it("does not warn when the parameter is compared with a local alias of state", () => {
    const source = contract(
      "\n  @instance owner: Address;\n  @instance fee: u32;\n  setFee(who: Address, v: u32): void {\n    who.requireAuth();\n    const o: Address = this.owner;\n    if (who != o) throw Error.Bad;\n    this.fee = v;\n  }\n",
      "@error\nexport enum Error { Bad = 1 }\n",
    );
    assert.deepEqual(warningsOf(source), []);
  });

  it("warns when the equality comparison does not actually guard the write", () => {
    const source = contract(
      "\n  @instance owner: Address;\n  @instance fee: u32;\n  setFee(who: Address, v: u32): void {\n    who.requireAuth();\n    if (who == this.owner) {\n      let x: u32 = 1;\n    }\n    this.fee = v;\n  }\n",
    );
    const warnings = warningsOf(source);
    assert.equal(warnings.length, 1, warnings.map((w) => w.message).join("\n"));
    assert.equal(warnings[0]?.code, "TSB101");
  });

  it("does not warn when the write is inside the positive guard", () => {
    const source = contract(
      "\n  @instance owner: Address;\n  @instance fee: u32;\n  setFee(who: Address, v: u32): void {\n    who.requireAuth();\n    if (who == this.owner) {\n      this.fee = v;\n    }\n  }\n",
    );
    assert.deepEqual(warningsOf(source), []);
  });
});
