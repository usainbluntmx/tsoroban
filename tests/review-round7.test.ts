import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { planBehaviorAssertions } from "../src/compiler/static-eval.js";
import { examplePath } from "./helpers.js";

function exampleTests(name: string): string {
  const outcome = checkSource(readFileSync(examplePath(`${name}/${name}.ts`), "utf8"), `${name}.ts`);
  assert.ok(outcome.ir);
  return emitTests(outcome.ir);
}

function inlineTests(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitTests(outcome.ir);
}

describe("P2-5: generated behavior assertions from deterministic default-argument paths", () => {
  it("generates an expected contract-error test with the SDK Err(Ok(ContractError)) shape", () => {
    const tests = inlineTests(`@error
export enum Error { Bad = 1 }
@contract
export class C {
  @instance n: u32;
  @constructor
  init(): void {
    this.n = 0;
  }
  boom(x: u32): u32 {
    if (x == 0) throw Error.Bad;
    return x;
  }
}
`);
    assert.match(tests, /fn boom_rejects_default_arguments\(\)/);
    assert.match(tests, /assert!\(matches!\(result, Err\(Ok\(crate::ContractError::Bad\)\)\), "expected Bad with default arguments/);
  });

  it("generates scalar return-value assertions for deterministic non-throwing methods", () => {
    const tests = inlineTests(`@contract
export class C {
  @instance n: u32;
  @constructor
  init(): void {
    this.n = 3;
  }
  value(): u32 {
    return this.n;
  }
  plus(a: u32): u32 {
    return this.n + a;
  }
}
`);
    assert.match(tests, /fn value_returns_default_value\(\)/);
    assert.match(tests, /assert_eq!\(value, 3u32, "value return value with default arguments"\)/);
    assert.match(tests, /fn plus_returns_default_value\(\)/);
    assert.match(tests, /assert_eq!\(value, 3u32, "plus return value with default arguments"\)/);
  });

  it("does not guess when a path is unknown (external calls, loops, unknown branches, switch)", () => {
    const source = `@client
export interface Token { transfer(from: Address, to: Address, amount: i128): void }
@contract
export class C {
  @instance token: Address;
  @instance n: u32;
  @constructor
  init(token: Address): void {
    this.token = token;
    this.n = 0;
  }
  @public
  external(x: i128): void {
    const t: Token = clientAt(Token, this.token);
    t.transfer(contractAddress(), contractAddress(), x);
  }
  loops(): u32 {
    let i: u32 = 0;
    while (this.n < 1) {
      i = i + 1;
    }
    return i;
  }
  branches(owner: Address): u32 {
    if (owner == contractAddress()) {
      return 1;
    }
    return 2;
  }
}
`;
    const outcome = checkSource(source, "inline.ts");
    assert.ok(outcome.ir);
    assert.deepEqual(planBehaviorAssertions(outcome.ir), []);
    const tests = emitTests(outcome.ir);
    assert.doesNotMatch(tests, /external_rejects_default_arguments|external_returns_default_value/);
    assert.doesNotMatch(tests, /loops_returns_default_value/);
    assert.doesNotMatch(tests, /branches_returns_default_value/);
  });

  it("covers the examples with error and return-value tests", () => {
    const escrow = exampleTests("escrow");
    assert.match(escrow, /fn fund_rejects_default_arguments\(\)/);
    assert.match(escrow, /ContractError::InvalidAmount/);
    assert.match(escrow, /fn release_rejects_default_arguments\(\)/);
    assert.match(escrow, /fn refund_rejects_default_arguments\(\)/);
    assert.match(escrow, /ContractError::NotFunded/);
    const registry = exampleTests("registry");
    assert.match(registry, /fn register_rejects_default_arguments\(\)/);
    assert.match(registry, /ContractError::Full/);
    assert.match(registry, /fn score_of_returns_default_value\(\)/);
    assert.match(registry, /assert_eq!\(value, 0u32/);
    assert.match(registry, /fn has_returns_default_value\(\)/);
    assert.match(registry, /assert_eq!\(value, false/);
    const counter = exampleTests("counter");
    assert.match(counter, /assert_eq!\(value, 1u32, "increment return value/);
    assert.match(counter, /assert_eq!\(value, 0u32, "value return value/);
    const notes = exampleTests("notes");
    assert.match(notes, /fn pin_rejects_default_arguments\(\)/);
    assert.match(notes, /ContractError::NotFound/);
    assert.match(notes, /fn label_of_returns_default_value\(\)/);
    assert.match(notes, /soroban_sdk::String::from_str\(&env, "s"\)/);
  });

  it("sums to 188 generated Rust tests across the ten examples", () => {
    // 52 default-argument behavior assertions (error, value and Result/void success) plus 25
    // generated non-default argument cases (one per overridable parameter plus an all-alternates
    // combination) on top of the 111 registration, state, smoke and auth tests.
    let total = 0;
    for (const name of ["counter", "token", "escrow", "registry", "order", "vault", "notes", "board", "staking", "sep41"]) {
      total += (exampleTests(name).match(/#\[test\]/g) ?? []).length;
    }
    assert.equal(total, 188);
  });
});
