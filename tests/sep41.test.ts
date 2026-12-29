import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { examplePath } from "./helpers.js";

const HEAD = `interface Pair { owner: Address; spender: Address }
@error
export enum Error { Low = 1 }
@event
export interface Moved { to: Address; amount: i128; to_muxed_id?: u64 }
`;

function contract(body: string, head = HEAD): string {
  return `${head}
@contract
export class C {
${body}
}
`;
}

function diagnostics(source: string): { code: string; message: string }[] {
  return checkSource(source, "c.ts").diagnostics;
}

function rustOf(source: string): string {
  const outcome = checkSource(source, "c.ts");
  assert.deepEqual(outcome.diagnostics, []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

function rejects(source: string, code: string, message: RegExp): void {
  const found = diagnostics(source);
  assert.ok(
    found.some((d) => d.code === code && message.test(d.message)),
    `expected ${code} ${message}, got ${JSON.stringify(found)}`,
  );
}

describe("struct keys in a Map", () => {
  it("stores and reads by a struct literal, a local and a parameter", () => {
    const rust = rustOf(
      contract(`  @persistent m: Map<Pair, i128>;
  @public
  put(owner: Address, spender: Address, key: Pair, x: i128): bool {
    owner.requireAuth();
    const local: Pair = { owner: owner, spender: spender };
    this.m.set(local, (this.m.get({ owner: owner, spender: spender }) ?? 0n) + x);
    return this.m.has(key);
  }`),
    );
    assert.match(rust, /M\(Pair\)/);
    assert.match(rust, /Pair \{/);
  });

  it("rejects TSB007 keys with a field that is not a scalar, and other collections", () => {
    const nested = `interface In { a: u32 }\ninterface Out { a: In }\ninterface List { a: Vec<u32> }\n`;
    for (const key of ["Out", "List", "Vec<u32>"]) {
      rejects(contract(`  @persistent m: Map<${key}, i128>;`, nested), "TSB007", /scalar/);
    }
    rejects(contract("  @persistent m: Map<Kind, i128>;", "enum Kind { A, B }"), "TSB007", /scalar/);
  });

  it("rejects TSB007 a key that can never fit in a ledger key", () => {
    const three = "interface K { first_owner: Address; second_owner: Address; third_owner: Address }";
    rejects(contract("  @persistent balances: Map<K, i128>;", three), "TSB007", /at least \d+ bytes .* over 250/);
    const numbers = "interface K { a: u64; b: u64; c: i128; d: Address }";
    assert.deepEqual(diagnostics(contract("  @persistent balances: Map<K, i128>;", numbers)), []);
  });

  it("rejects a key literal of the wrong type or with a missing field", () => {
    const field = "  @persistent m: Map<Pair, i128>;\n";
    rejects(contract(`${field}  f(a: Address): i128 { return this.m.get(a) ?? 0n; }`), "TSB003", /Pair/);
    assert.notDeepEqual(diagnostics(contract(`${field}  f(a: Address): i128 { return this.m.get({ owner: a }) ?? 0n; }`)), []);
  });
});

describe("ledgerSequence()", () => {
  it("is a u32 read from the ledger", () => {
    const rust = rustOf(contract("  f(): u32 { return ledgerSequence() + 1; }"));
    assert.match(rust, /env\.ledger\(\)\.sequence\(\)/);
  });

  it("rejects arguments and other types", () => {
    rejects(contract("  f(): u32 { return ledgerSequence(1); }"), "TSB009", /no arguments/);
    rejects(contract("  f(): u64 { return ledgerSequence(); }"), "TSB003", /u64/);
  });

  it("generates no behavior assertion that depends on it", () => {
    const outcome = checkSource(contract("  f(): bool { return ledgerSequence() > 5; }"), "c.ts");
    assert.ok(outcome.ir);
    assert.doesNotMatch(emitTests(outcome.ir), /f_returns_default_value/);
  });
});

describe("MuxedAddress parameters", () => {
  it("gives the address and the optional id", () => {
    const rust = rustOf(
      contract(`  f(to: MuxedAddress): u64 {
    to.address().requireAuth();
    return to.id() ?? 0n;
  }`),
    );
    assert.match(rust, /to: MuxedAddress/);
    assert.match(rust, /to\.address\(\)/);
    assert.match(rust, /to\.id\(\)/);
  });

  it("rejects TSB002 everywhere else", () => {
    for (const source of [
      contract("  @instance a: MuxedAddress;"),
      contract("  @persistent m: Map<MuxedAddress, i128>;"),
      contract("  @constructor init(a: MuxedAddress): void {}"),
      contract("  f(a: Vec<MuxedAddress>): void {}"),
      contract("  f(a: MuxedAddress): MuxedAddress { return a; }"),
      contract("  f(a: MuxedAddress): void { const b: MuxedAddress = a; }"),
      contract("  f(): void {}", "interface P { a: MuxedAddress }"),
      contract("  f(): void {}", "@event\nexport interface E { a: MuxedAddress }"),
    ]) {
      const errors = diagnostics(source).filter((d) => d.code !== "TSB101");
      assert.ok(errors.length > 0, source);
    }
  });

  it("points to .address() and ?? when they are missing", () => {
    rejects(contract("  f(to: MuxedAddress): void { to.requireAuth(); }"), "TSB008", /to\.address\(\)\.requireAuth/);
    rejects(contract("  @instance a: Address;\n  f(to: MuxedAddress): void { this.a = to; }"), "TSB003", /use \.address\(\)/);
    rejects(contract("  f(to: MuxedAddress): u64 { return to.id(); }"), "TSB011", /MuxedAddress\.id/);
    rejects(contract("  f(to: MuxedAddress): u64 { return to.memo(); }"), "TSB009", /only supports/);
    rejects(contract("  f(to: MuxedAddress): u64 { return to.id(1) ?? 0n; }"), "TSB009", /no arguments/);
  });

  it("counts for the authorization warnings as an Address parameter does", () => {
    const codes = (body: string): string[] => diagnostics(contract(body)).map((d) => d.code);
    const state = "  @instance n: u32;\n  @persistent bal: Map<Address, i128>;\n";
    assert.deepEqual(
      codes(`${state}  @public f(who: MuxedAddress, n: u32): void { who.address().requireAuth(); this.n = n; }`),
      codes(`${state}  @public f(who: Address, n: u32): void { who.requireAuth(); this.n = n; }`),
    );
    assert.deepEqual(
      codes(`${state}  @public f(who: MuxedAddress, x: i128): void { this.bal.set(who.address(), x); }`),
      codes(`${state}  @public f(who: Address, x: i128): void { this.bal.set(who, x); }`),
    );
    const drain = (type: string, who: string): string =>
      `  @instance tk: Address;\n  @public f(who: ${type}, x: i128): void { ${who}.requireAuth(); tokenTransfer(this.tk, contractAddress(), ${who}, x); }`;
    assert.ok(codes(drain("Address", "who")).length > 0);
    assert.deepEqual(codes(drain("MuxedAddress", "who.address()")), codes(drain("Address", "who")));
  });
});

describe("optional event fields", () => {
  it("emits None when omitted, Some for a value and passes to.id() through", () => {
    const rust = rustOf(
      contract(`  f(to: MuxedAddress, memo: u64): void {
    emit(Moved, { to: to.address(), amount: 1n });
    emit(Moved, { to: to.address(), amount: 1n, to_muxed_id: memo });
    emit(Moved, { to: to.address(), amount: 1n, to_muxed_id: to.id() });
  }`),
    );
    assert.match(rust, /to_muxed_id: Option<u64>/);
    assert.match(rust, /to_muxed_id: None/);
    assert.match(rust, /to_muxed_id: Some\(memo\)/);
    assert.match(rust, /to_muxed_id: to\.id\(\)/);
  });

  it("rejects optional topics, wrong types and optional members outside events", () => {
    rejects(contract("  f(): void {}", "@event\nexport interface E { who?: Address; n: u32 }"), "TSB012", /topics/);
    rejects(contract("  f(a: Address): void { emit(Moved, { to: a, amount: 1n, to_muxed_id: true }); }"), "TSB012", /to_muxed_id/);
    rejects(contract("  f(a: Address): void { emit(Moved, { to: a }); }"), "TSB012", /missing field 'amount'/);
    rejects(contract("  f(): void {}", "interface P { a?: u32 }"), "TSB001", /only supported in @event/);
  });
});

describe("examples/sep41", () => {
  const source = readFileSync(examplePath("sep41/sep41.ts"), "utf8");

  it("declares the ten SEP-41 methods with the SDK argument names and types", () => {
    const rust = rustOf(source).replace(/\s+/g, " ").replace(/,? \)/g, ")").replace(/\( /g, "(");
    for (const signature of [
      "allowance(env: Env, from: Address, spender: Address) -> i128",
      "approve(env: Env, from: Address, spender: Address, amount: i128, live_until_ledger: u32)",
      "balance(env: Env, id: Address) -> i128",
      "transfer(env: Env, from: Address, to: MuxedAddress, amount: i128)",
      "transfer_from(env: Env, spender: Address, from: Address, to: Address, amount: i128)",
      "burn(env: Env, from: Address, amount: i128)",
      "burn_from(env: Env, spender: Address, from: Address, amount: i128)",
      "decimals(env: Env) -> u32",
      "name(env: Env) -> String",
      "symbol(env: Env) -> String",
    ]) {
      assert.ok(rust.includes(`pub fn ${signature}`), signature);
    }
  });

  it("generates a missing-auth test for every method that moves tokens", () => {
    const outcome = checkSource(source, "sep41.ts");
    assert.ok(outcome.ir);
    const tests = emitTests(outcome.ir);
    for (const name of ["mint", "approve", "transfer", "transfer_from", "burn", "burn_from"]) {
      assert.match(tests, new RegExp(`fn ${name}_without_auth_is_rejected`));
    }
  });
});
