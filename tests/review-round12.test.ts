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

const PRELUDE = `@client
export interface Tok {
  transfer(from: Address, to: Address, amount: i128): void;
  // @view
  balance(owner: Address): i128;
}
@error
export enum Error { Low = 1, Denied = 2 }
@union
export interface Cmd { Pay(to: Address, x: i128): void; Stop: void; }
interface Pay { to: Address; amount: i128 }
interface Deal { seller: Address; amount: i128 }
`;

const STATE = `
  @instance tk: Address;
  @instance owner: Address;
  @persistent bal: Map<Address, i128>;
  @persistent admins: Map<Address, bool>;
  @persistent list: Vec<Address>;
  @persistent deals: Map<u32, Deal>;
  @instance me: Address;
  @constructor init(tk: Address, owner: Address): void {
    this.tk = tk;
    this.owner = owner;
    this.me = contractAddress();
  }
`;

function contractWith(body: string, prelude = PRELUDE): string {
  return `${prelude}\n@contract\nexport class C {\n${STATE}\n${body}\n}\n`;
}

function warningCodes(source: string): string[] {
  return checkSource(source, "fixture.ts")
    .diagnostics.filter((d) => d.severity === "warning")
    .map((d) => d.code);
}

function errorCodes(source: string): string[] {
  return checkSource(source, "fixture.ts")
    .diagnostics.filter((d) => d.severity === "error")
    .map((d) => d.code);
}

// The payout list from the seventh review: every one of these drains the contract's own funds
// to whoever calls with their own signature, so each must warn TSB103.
const DRAINS: Record<string, string> = {
  "d01-direct": `@public
  drain(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`,
  "d02-struct-field": `@public
  drain(p: Pay, x: i128): void {
    p.to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), p.to, x);
  }`,
  "d03-struct-local": `@public
  drain(p: Pay, x: i128): void {
    const who: Address = p.to;
    who.requireAuth();
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "d04-struct-inline": `@public
  drain(to: Address, x: i128): void {
    const p: Pay = { to: to, amount: x };
    p.to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), p.to, p.amount);
  }`,
  "d05-forof": `@public
  drain(list2: Vec<Address>, x: i128): void {
    for (const who of list2) {
      who.requireAuth();
      tokenTransfer(this.tk, contractAddress(), who, x);
    }
  }`,
  "d06-vecget": `@public
  drain(list2: Vec<Address>, to: Address, x: i128): void {
    const who: Address = list2.get(0) ?? to;
    who.requireAuth();
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "d07-switch": `@public
  drain(cmd: Cmd): void {
    switch (cmd) {
      case Cmd.Pay(to, x): {
        to.requireAuth();
        tokenTransfer(this.tk, contractAddress(), to, x);
      }
      case Cmd.Stop: { }
    }
  }`,
  "d08-state-vecget": `@public
  drain(to: Address, x: i128): void {
    const who: Address = this.list.get(0) ?? to;
    who.requireAuth();
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "d09-source-param": `@public
  drain(from: Address, to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, from, to, x);
  }`,
  "d10-client-param": `@public
  drain(from: Address, to: Address, x: i128): void {
    to.requireAuth();
    const t: Tok = clientAt(Tok, this.tk);
    t.transfer(from, to, x);
  }`,
  "d11-state-own": `@public
  drain(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, this.me, to, x);
  }`,
  "d12-local-reassign-if": `@public
  drain(to: Address, flag: bool, x: i128): void {
    to.requireAuth();
    let me: Address = to;
    if (flag) {
      me = contractAddress();
    }
    tokenTransfer(this.tk, me, to, x);
  }`,
  "d13-owner-break": `@public
  drain(to: Address, flag: bool, x: i128): void {
    if (flag) {
      this.owner.requireAuth();
    } else {
      to.requireAuth();
    }
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`,
  "d14-branch-guard": `@public
  drain(to: Address, flag: bool, x: i128): void {
    if (flag) {
      if (to != this.owner) throw Error.Denied;
    }
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`,
  "d15-mixed-paths": `@public
  drain(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
    if (to == this.owner) {
      tokenTransfer(this.tk, contractAddress(), to, x);
    }
  }`,
  "d16-w-reassign": `@public
  drain(to: Address, x: i128): void {
    let w: Address = this.owner;
    w = to;
    w.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`,
  "d17-w-reassign-if": `@public
  drain(to: Address, flag: bool, x: i128): void {
    let w: Address = this.owner;
    if (flag) {
      w = to;
    }
    w.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`,
  "d18-owner-overwritten": `@public
  drain(to: Address, x: i128): void {
    this.owner = to;
    this.owner.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`,
  "d19-owner-compare-overwritten": `@public
  drain(to: Address, x: i128): void {
    this.owner = to;
    if (to != this.owner) throw Error.Denied;
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`,
};

// Legitimate payouts: someone stored in the contract vouches for the payout.
const LEGITIMATE: Record<string, string> = {
  "c01-vault": `withdraw(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    this.bal.set(who, b - x);
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "c02-owner-pay": `payout(to: Address, x: i128): void {
    this.owner.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`,
  "c03-admin-map": `claim(who: Address, x: i128): void {
    who.requireAuth();
    const ok: bool = this.admins.get(who) ?? false;
    if (!ok) throw Error.Denied;
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "c04-admin-has": `claim(who: Address, x: i128): void {
    who.requireAuth();
    if (!this.admins.has(who)) throw Error.Denied;
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "c05-two-guards": `pay(who: Address, x: i128): void {
    who.requireAuth();
    if (who != this.owner && who != this.tk) throw Error.Denied;
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "c06-deal-field": `claim(id: u32, to: Address): void {
    const fallback: Deal = { seller: this.owner, amount: 0n };
    const d: Deal = this.deals.get(id) ?? fallback;
    if (d.seller != to) throw Error.Denied;
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, d.amount);
  }`,
  "c07-deposit": `deposit(from: Address, x: i128): i128 {
    from.requireAuth();
    const t: Tok = clientAt(Tok, this.tk);
    t.transfer(from, contractAddress(), x);
    this.bal.set(from, (this.bal.get(from) ?? 0n) + x);
    return x;
  }`,
  "c08-balance-reread": `pay(who: Address, x: i128): void {
    who.requireAuth();
    if ((this.bal.get(who) ?? 0n) < x) throw Error.Low;
    this.bal.set(who, (this.bal.get(who) ?? 0n) - x);
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
};

describe("X2: TSB103 flags every drain variant (payout without a stored voucher)", () => {
  for (const [name, body] of Object.entries(DRAINS)) {
    it(`warns TSB103 for ${name}`, () => {
      const codes = warningCodes(contractWith(body));
      assert.ok(codes.includes("TSB103"), `${name}: got ${codes.join(", ") || "no warnings"}`);
      assert.ok(!codes.includes("TSB100"), `${name}: unexpected TSB100`);
    });
  }
});

describe("X1: legitimate payouts are not flagged", () => {
  for (const [name, body] of Object.entries(LEGITIMATE)) {
    it(`leaves ${name} clean`, () => {
      const codes = warningCodes(contractWith(body));
      assert.deepEqual(codes, [], `${name}: ${codes.join(", ")}`);
    });
  }

  it("passes the mainnet/MCP gate for the vault withdraw and blocks the drain", () => {
    const withdraw = buildContract(contractWith(LEGITIMATE["c01-vault"] as string), "vault.ts", {
      outRoot: mkdtempSync(join(tmpdir(), "tsoroban-x1-")),
      runStellar: false,
      denyAuthWarnings: true,
    });
    assert.equal(withdraw.ok, true);
    const drain = buildContract(contractWith(DRAINS["d01-direct"] as string), "drain.ts", {
      outRoot: mkdtempSync(join(tmpdir(), "tsoroban-x1-")),
      runStellar: false,
      denyAuthWarnings: true,
    });
    assert.equal(drain.ok, false);
    assert.match(drain.toolOutput ?? "", /TSB100\/TSB103/);
    assert.match(drain.toolOutput ?? "", /--allow-warnings/);
  });

  it("still flags a drain under @public", () => {
    const codes = warningCodes(contractWith(DRAINS["d01-direct"] as string));
    assert.deepEqual(codes, ["TSB103"]);
  });
});

describe("X5: per-method // @allow annotation", () => {
  it("silences TSB103 for the annotated method only", () => {
    const source = contractWith(`// @allow TSB103: demo faucet pays the caller
  @public
  drain(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }
  @public
  other(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`);
    const warnings = checkSource(source, "allow.ts").diagnostics.filter((d) => d.severity === "warning");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.code, "TSB103");
    assert.match(warnings[0]?.message ?? "", /'other'/);
  });

  it("does not leak to the next method and ignores a comment that is not alone on its line", () => {
    const source = contractWith(`// @allow TSB103: first only
  @public
  drain(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }
  @public
  other(to: Address, x: i128): void { // @allow TSB103: trailing comment
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`);
    // The trailing comment is reported (TSB102) and ignored; only the second method warns.
    assert.deepEqual(warningCodes(source), ["TSB102", "TSB103"]);
  });

  it("cannot allow TSB100", () => {
    const source = contractWith(`// @allow TSB100: nope
  @public
  drain(to: Address, x: i128): void {
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`);
    assert.ok(warningCodes(source).includes("TSB100"));
  });
});

describe("X3: generated tests compile when the constructor receives a Vec", () => {
  it("writes nested Vec types and typed empty Vecs in the test module", () => {
    const source = `interface P { a: u32; b: bool }
@contract
export class M {
  @instance admins: Vec<Address>;
  @persistent names: Vec<string>;
  @persistent ps: Vec<P>;
  @instance n: u32;
  @constructor
  init(admins: Vec<Address>, label: string): void {
    this.admins = admins;
    this.names = [];
    this.ps = [];
    this.n = 0;
  }
  @public
  data(v: Vec<P>): u32 {
    return v.len();
  }
  @public
  count(v: Vec<string>): u32 {
    return this.admins.len() + this.names.len() + this.ps.len() + v.len();
  }
}
`;
    const outcome = checkSource(source, "m.ts");
    assert.deepEqual(outcome.diagnostics, []);
    assert.ok(outcome.ir);
    const tests = emitTests(outcome.ir);
    assert.match(tests, /let arg_0: soroban_sdk::Vec<soroban_sdk::Address> = soroban_sdk::Vec::<soroban_sdk::Address>::new\(&env\);/);
    assert.match(tests, /let arg_1: soroban_sdk::String = soroban_sdk::String::from_str\(&env, "arg1"\);/);
    assert.match(tests, /soroban_sdk::Vec::<soroban_sdk::String>::new\(&env\)/);
    assert.match(tests, /soroban_sdk::Vec::<crate::P>::new\(&env\)/);
    // The returned Rust is also valid for the constructor state assertion.
    const rust = emitRust(outcome.ir).rust;
    assert.match(rust, /pub fn __constructor/);
  });

  it("types a Vec<string> state assignment inside a constructor with parameters", () => {
    const source = `@contract
export class C {
  @instance n: u32;
  @persistent names: Vec<string>;
  @constructor
  init(n: u32): void {
    this.n = n;
    this.names = [];
  }
  count(): u32 {
    return this.names.len();
  }
}
`;
    const outcome = checkSource(source, "c.ts");
    assert.deepEqual(outcome.diagnostics, []);
    assert.ok(outcome.ir);
    const tests = emitTests(outcome.ir);
    assert.match(tests, /let arg_0: u32 = 7u32;/);
  });
});

describe("X4: a state field named self is rejected", () => {
  it("reports TSB026 because DataKey::Self is a Rust keyword", () => {
    const source = `@contract
export class C {
  @instance self: Address;
  @constructor init(a: Address): void { this.self = a; }
}
`;
    assert.deepEqual(errorCodes(source), ["TSB026"]);
  });
});

describe("X5: chained ??, gate wording and docs", () => {
  it("accepts a ?? b ?? c and emits lazy matches", () => {
    const source = `@contract
export class C {
  @instance n: u32;
  @persistent m: Map<u32, u32>;
  @constructor init(): void { this.n = 5; }
  f(k: u32): u32 {
    return this.m.get(k) ?? this.m.get(k + 1) ?? this.n;
  }
}
`;
    const outcome = checkSource(source, "chain.ts");
    assert.deepEqual(outcome.diagnostics, []);
    assert.ok(outcome.ir);
    const rust = emitRust(outcome.ir).rust;
    assert.match(rust, /match __f \{ Some\(__x\) => __x, None => /);
    assert.doesNotMatch(rust, /unwrap_or\({/);
  });

  it("still rejects a ?? default of the wrong type", () => {
    const source = `@contract
export class C {
  @instance n: u32;
  @persistent m: Map<u32, u32>;
  @constructor init(): void { this.n = 5; }
  f(k: u32): u32 {
    return this.m.get(k) ?? "x";
  }
}
`;
    assert.ok(errorCodes(source).includes("TSB003"));
  });

  it("documents chained ??, the TSB103 rule and the gate codes", () => {
    const docs = readFileSync(new URL("../../docs/language.md", import.meta.url), "utf8");
    assert.match(docs, /chained/i);
    assert.match(docs, /TSB100`\/`TSB103|TSB100\/TSB103/);
    const agents = readFileSync(new URL("../../AGENTS.md", import.meta.url), "utf8");
    assert.match(agents, /denyAuthWarnings` = TSB100\/TSB103/);
  });
});
