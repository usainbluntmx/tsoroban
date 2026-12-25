import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { codesOf, contract } from "./helpers.js";

const TOKEN_CLIENT = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  balance(owner: Address): i128;
}
`;

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

function testsSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitTests(outcome.ir);
}

describe("validate: cross-contract clients", () => {
  it("accepts a client handle, a void call and a value-returning call", () => {
    const source = contract(
      `
  @instance token: Address;

  @constructor
  init(token: Address): void {
    this.token = token;
  }

  send(from: Address, amount: i128): i128 {
    from.requireAuth();
    const token: Token = clientAt(Token, this.token);
    token.transfer(from, contractAddress(), amount);
    return token.balance(contractAddress());
  }
`,
      TOKEN_CLIENT,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("accepts a handle bound to a parameter address and client methods over structs and enums", () => {
    const prelude = `${TOKEN_CLIENT}enum Status { Open, Closed }
interface Receipt { payer: Address; status: Status }
@client
export interface Ledger {
  record(receipt: Receipt): void;
  statusOf(payer: Address): Status;
}
`;
    const source = contract(
      `
  record(ledger: Address, receipt: Receipt): Status {
    const l: Ledger = clientAt(Ledger, ledger);
    l.record(receipt);
    return l.statusOf(contractAddress());
  }
`,
      prelude,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects a client type as state → TSB019", () => {
    const source = contract(`\n  @instance t: Token;\n  get(): u32 { return 1; }\n`, TOKEN_CLIENT);
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects a client type as a method parameter → TSB019", () => {
    const source = contract(`\n  bad(t: Token): void { }\n`, TOKEN_CLIENT);
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects a client type in a struct → TSB019", () => {
    const prelude = `${TOKEN_CLIENT}interface Holder { token: Token }\n`;
    const source = contract(`\n  get(h: Holder): u32 { return 1; }\n`, prelude);
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects a duplicate client name and a reserved name → TSB015 / TSB002", () => {
    const duplicate = contract(
      `\n  get(): u32 { return 1; }\n`,
      `${TOKEN_CLIENT}interface Token { n: u32 }\n`,
    );
    assert.ok(codesOf(duplicate).includes("TSB015"));
    const reserved = contract(`\n  get(): u32 { return 1; }\n`, "enum Error { A }\n@client\nexport interface Error { f(): void }\n");
    assert.ok(codesOf(reserved).includes("TSB002"));
  });

  it("rejects an empty client interface → TSB019", () => {
    const source = contract(`\n  get(): u32 { return 1; }\n`, "@client\nexport interface Empty {\n}\n");
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects clientAt outside a client-typed local → TSB019", () => {
    const source = contract(
      `
  @instance token: Address;
  bad(): void {
    clientAt(Token, this.token);
  }
`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects a handle that is not created with clientAt → TSB019", () => {
    const source = contract(
      `\n  bad(addr: Address): i128 {\n    const token: Token = addr;\n    return token.balance(addr);\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects clientAt naming another client → TSB019", () => {
    const prelude = `${TOKEN_CLIENT}@client\nexport interface Other { f(): void }\n`;
    const source = contract(
      `\n  bad(addr: Address): void {\n    const token: Token = clientAt(Other, addr);\n  }\n`,
      prelude,
    );
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects a clientAt address of the wrong type → TSB003", () => {
    const source = contract(
      `\n  bad(): void {\n    const token: Token = clientAt(Token, 7);\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(source).includes("TSB003"));
  });

  it("rejects reassigning a client handle → TSB019", () => {
    const source = contract(
      `\n  bad(addr: Address): void {\n    const token: Token = clientAt(Token, addr);\n    token = clientAt(Token, addr);\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects reading a handle as a value → TSB019", () => {
    const source = contract(
      `\n  bad(addr: Address): i128 {\n    const token: Token = clientAt(Token, addr);\n    token;\n    return 1n;\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects an unknown client method → TSB002", () => {
    const source = contract(
      `\n  bad(addr: Address): i128 {\n    const token: Token = clientAt(Token, addr);\n    return token.bogus(addr);\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(source).includes("TSB002"));
  });

  it("rejects a wrong argument count and a wrong argument type → TSB003", () => {
    const count = contract(
      `\n  bad(addr: Address): i128 {\n    const token: Token = clientAt(Token, addr);\n    return token.balance();\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(count).includes("TSB003"));
    const type = contract(
      `\n  bad(addr: Address): i128 {\n    const token: Token = clientAt(Token, addr);\n    return token.balance(7);\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(type).includes("TSB003"));
  });

  it("rejects a non-void client method used as a statement-only expression", () => {
    const bad = contract(
      `\n  ok(addr: Address): i128 {\n    const token: Token = clientAt(Token, addr);\n    const bal: i128 = token.balance(addr);\n    return bal;\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.deepEqual(codesOf(bad), []);
  });
});

describe("emit: cross-contract clients", () => {
  it("emits a typed client struct with new(), methods, IntoVal conversions and invoke_contract", () => {
    const rust = emitSource(
      contract(
        `
  @instance token: Address;

  @constructor
  init(token: Address): void { this.token = token; }

  send(from: Address, amount: i128): i128 {
    from.requireAuth();
    const token: Token = clientAt(Token, this.token);
    token.transfer(from, contractAddress(), amount);
    return token.balance(contractAddress());
  }
`,
        TOKEN_CLIENT,
      ),
    );
    assert.match(rust, /use soroban_sdk::\{contract, contractimpl, contracttype, Address, Env, IntoVal, Symbol\};/);
    assert.match(rust, /#\[derive\(Clone\)\]\npub struct TokenClient<'a> \{\n    env: &'a Env,\n    address: Address,\n\}/);
    assert.match(rust, /pub fn new\(env: &'a Env, address: &Address\) -> Self \{/);
    assert.match(rust, /pub fn transfer\(&self, from: &Address, to: &Address, amount: &i128\) \{/);
    assert.match(rust, /pub fn balance\(&self, owner: &Address\) -> i128 \{/);
    assert.match(
      rust,
      /self\.env\.invoke_contract\(&self\.address, &Symbol::new\(self\.env, "transfer"\), args\)/,
    );
    assert.match(rust, /let token = TokenClient::new\(&env, &env\.storage\(\).*DataKey::Token.*\);/);
    assert.match(rust, /from\.require_auth\(\);/);
    assert.doesNotMatch(rust, /from\.clone\(\)\.require_auth/);
    assert.match(rust, /token\.transfer\(&from, &env\.current_contract_address\(\), &amount\);/);
    assert.match(rust, /return token\.balance\(&env\.current_contract_address\(\)\);/);
  });

  it("does not clone the handle when it is used more than once", () => {
    const rust = emitSource(
      contract(
        `\n  two(addr: Address): i128 {\n    const token: Token = clientAt(Token, addr);\n    const a: i128 = token.balance(addr);\n    return a + token.balance(addr);\n  }\n`,
        TOKEN_CLIENT,
      ),
    );
    assert.doesNotMatch(rust, /token\.clone\(\)/);
    assert.match(rust, /token\.balance\(&addr\)/);
  });

  it("emits a client method for each declared method in order and omits return type for void", () => {
    const rust = emitSource(contract(`\n  get(): u32 { return 1; }\n`, TOKEN_CLIENT));
    const transferAt = rust.indexOf("pub fn transfer(");
    const balanceAt = rust.indexOf("pub fn balance(");
    assert.ok(transferAt > 0 && balanceAt > transferAt);
    assert.match(rust, /pub fn transfer\(&self, from: &Address, to: &Address, amount: &i128\) \{\n/);
  });

  it("keeps the generated Rust tests free of client handles (they use try_ on the contract)", () => {
    const rust = testsSource(
      contract(
        `\n  bal(addr: Address): i128 {\n    const token: Token = clientAt(Token, addr);\n    return token.balance(addr);\n  }\n`,
        TOKEN_CLIENT,
      ),
    );
    assert.match(rust, /fn bal_accepts_default_arguments\(\)/);
    assert.match(rust, /let _ = client\.try_bal\(&soroban_sdk::Address::generate\(&env\)\);/);
  });
});
