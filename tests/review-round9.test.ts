import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { planBehaviorAssertions } from "../src/compiler/static-eval.js";
import { examplePath } from "./helpers.js";

function emitted(source: string): string {
  const outcome = checkSource(source, "fixture.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitTests(outcome.ir);
}

function exampleTests(name: string): string {
  const outcome = checkSource(readFileSync(examplePath(`${name}/${name}.ts`), "utf8"), `${name}.ts`);
  assert.ok(outcome.ir);
  return emitTests(outcome.ir);
}

describe("P2-5 (review 6): behavior assertions for generated argument cases", () => {
  it("emits a second case per parameter with a renderable non-default value", () => {
    const tests = emitted(`@error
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
    // Default arguments: the specific contract error, as before.
    assert.match(tests, /fn boom_rejects_default_arguments\(\)/);
    assert.match(tests, /client\.try_boom\(&0u32\);/);
    assert.match(tests, /"expected Bad with default arguments/);
    // x = 1 takes the other branch; the method can throw, so it returns Result and the
    // success shape is Ok(Ok(value)).
    assert.match(tests, /fn boom_returns_value_1\(\)/);
    assert.match(tests, /let result = client\.try_boom\(&1u32\);/);
    assert.match(tests, /Ok\(Ok\(value\)\) => assert_eq!\(value, 1u32, "boom return value with arguments \(1u32\)"\)/);
  });

  it("reports the contract error that only appears with a non-default argument", () => {
    const tests = emitted(`@error
export enum Error { TooBig = 1 }
@contract
export class C {
  @instance n: u32;
  @constructor
  init(): void {
    this.n = 0;
  }
  put(x: u32): u32 {
    if (x > 0) throw Error.TooBig;
    return x;
  }
}
`);
    assert.match(tests, /fn put_returns_default_value\(\)/);
    assert.match(tests, /Ok\(Ok\(value\)\) => assert_eq!\(value, 0u32, "put return value with default arguments"\),/);
    assert.match(tests, /fn put_rejects_arguments_1\(\)/);
    assert.match(tests, /let result = client\.try_put\(&1u32\);/);
    assert.match(tests, /Err\(Ok\(crate::ContractError::TooBig\)\)\), "expected TooBig with arguments \(1u32\)/);
  });

  it("covers functions that return Result: Ok(Ok(value)) and Ok(Ok(()))", () => {
    const tests = emitted(`@error
export enum Error { TooBig = 1 }
@contract
export class C {
  @instance n: u32;
  @constructor
  init(): void {
    this.n = 0;
  }
  add(a: u32, b: u32): u32 {
    if (a > 100) throw Error.TooBig;
    return a + b;
  }
  @public
  bump(): void {
    if (this.n > 10) throw Error.TooBig;
    this.n = this.n + 1;
  }
}
`);
    // Non-void Result function: the client returns Ok(Ok(value)) on success.
    assert.match(tests, /fn add_returns_default_value\(\)/);
    assert.match(tests, /let result = client\.try_add\(&0u32, &0u32\);/);
    assert.match(tests, /Ok\(Ok\(value\)\) => assert_eq!\(value, 0u32, "add return value with default arguments"\)/);
    assert.match(tests, /fn add_returns_value_1\(\)/);
    assert.match(tests, /Ok\(Ok\(value\)\) => assert_eq!\(value, 1u32, "add return value with arguments \(1u32, 0u32\)"\)/);
    assert.match(tests, /other => panic!\("add: expected a value with arguments \(0u32, 1u32\), got \{:\?\}", other\)/);
    // Void Result function: a deterministic success is Ok(Ok(())).
    assert.match(tests, /fn bump_returns_default_value\(\)/);
    assert.match(tests, /let result = client\.try_bump\(\);/);
    assert.match(tests, /assert!\(matches!\(result, Ok\(Ok\(\(\)\)\)\), "expected Ok\(\(\)\) with default arguments/);
  });

  it("renders enum, string and bool alternatives and enum return values", () => {
    const tests = emitted(`enum Mode { A, B, C }
@contract
export class C {
  @instance mode: Mode;
  @constructor
  init(): void {
    this.mode = Mode.A;
  }
  modeOf(): Mode {
    return this.mode;
  }
  pick(m: Mode, s: string, flag: bool): bool {
    if (flag) {
      return m == Mode.B;
    }
    return s == "s";
  }
}
`);
    // Enum return value with the default state.
    assert.match(tests, /fn mode_of_returns_default_value\(\)/);
    assert.match(tests, /assert_eq!\(value, crate::Mode::A, "modeOf return value with default arguments"\);/);
    // Argument cases: m = Mode.B, s = "t" and flag = true, each with the other arguments defaulted.
    assert.match(tests, /fn pick_returns_value_1\(\)/);
    assert.match(
      tests,
      /client\.pick\(&crate::Mode::B, &soroban_sdk::String::from_str\(&env, "s"\), &false\);/,
    );
    assert.match(
      tests,
      /assert_eq!\(value, true, "pick return value with arguments \(crate::Mode::B, soroban_sdk::String::from_str\(&env, \\"s\\"\), false\)"\);/,
    );
    assert.match(tests, /fn pick_returns_value_2\(\)/);
    assert.match(
      tests,
      /client\.pick\(&crate::Mode::A, &soroban_sdk::String::from_str\(&env, "t"\), &false\);/,
    );
    assert.match(tests, /fn pick_returns_value_3\(\)/);
    assert.match(
      tests,
      /client\.pick\(&crate::Mode::A, &soroban_sdk::String::from_str\(&env, "s"\), &true\);/,
    );
    assert.match(tests, /assert_eq!\(value, false, "pick return value with arguments \(crate::Mode::A, soroban_sdk::String::from_str\(&env, \\"s\\"\), true\)"\);/);
    assert.match(
      tests,
      /assert_eq!\(value, false, "pick return value with arguments \(crate::Mode::A, soroban_sdk::String::from_str\(&env, \\"t\\"\), false\)"\);/,
    );
  });

  it("keeps a default call that traps unpredicted while still covering non-trapping arguments", () => {
    const source = `@contract
export class C {
  @instance n: u32;
  @constructor
  init(): void {
    this.n = 0;
  }
  dec(x: u32): u32 {
    return x - 1;
  }
}
`;
    const outcome = checkSource(source, "dec.ts");
    assert.ok(outcome.ir);
    const plans = planBehaviorAssertions(outcome.ir);
    assert.equal(plans.length, 1);
    assert.equal(plans[0]?.isDefault, false);
    assert.deepEqual(plans[0]?.overrides.map((override) => override.index), [0]);
    const tests = emitTests(outcome.ir);
    assert.doesNotMatch(tests, /_returns_default_value|_rejects_default_arguments/);
    assert.match(tests, /fn dec_returns_value_1\(\)/);
    assert.match(tests, /assert_eq!\(value, 0u32, "dec return value with arguments \(1u32\)"\);/);
  });

  it("covers the examples with generated argument cases and Result returns", () => {
    const registry = exampleTests("registry");
    assert.match(registry, /fn register_rejects_arguments_1\(\)/);
    assert.match(registry, /let result = client\.try_register\(&soroban_sdk::Address::generate\(&env\), &1u32\);/);
    const order = exampleTests("order");
    assert.match(order, /fn add_line_returns_default_value\(\)/);
    assert.match(order, /assert!\(matches!\(result, Ok\(Ok\(\(\)\)\)\), "expected Ok\(\(\)\) with default arguments/);
    assert.match(order, /fn add_line_returns_value_3\(\)/);
    assert.match(order, /client\.try_addLine\(&0u32, &0u32, &1u32\);/);
    assert.match(order, /fn status_of_returns_default_value\(\)/);
    assert.match(order, /assert_eq!\(value, crate::Status::Created, "statusOf return value with default arguments"\);/);
    assert.match(order, /fn line_status_returns_value_1\(\)/);
    const notes = exampleTests("notes");
    assert.match(notes, /fn add_returns_default_value\(\)/);
    assert.match(notes, /Ok\(Ok\(value\)\) => assert_eq!\(value, 1u32, "add return value with default arguments"\)/);
    assert.match(notes, /fn add_returns_value_1\(\)/);
    const token = exampleTests("token");
    assert.match(token, /fn mint_returns_default_value\(\)/);
    assert.match(token, /assert!\(matches!\(result, Ok\(Ok\(\(\)\)\)\), "expected Ok\(\(\)\) with default arguments/);
    assert.match(token, /fn transfer_rejects_arguments_1\(\)/);
    assert.match(token, /ContractError::InsufficientBalance\)\)\), "expected InsufficientBalance with arguments \(soroban_sdk::Address::generate\(&env\), soroban_sdk::Address::generate\(&env\), 1i128\)/);
  });

  it("counts 77 behavior plans (52 default and 25 generated argument cases) across the examples", () => {
    let defaults = 0;
    let alternates = 0;
    for (const name of ["counter", "token", "escrow", "registry", "order", "vault", "notes", "board", "staking", "sep41"]) {
      const outcome = checkSource(readFileSync(examplePath(`${name}/${name}.ts`), "utf8"), `${name}.ts`);
      assert.ok(outcome.ir);
      for (const plan of planBehaviorAssertions(outcome.ir)) {
        if (plan.isDefault) defaults += 1;
        else alternates += 1;
      }
    }
    assert.equal(defaults, 52);
    assert.equal(alternates, 25);
  });
});
