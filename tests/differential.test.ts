import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { generateDifferentialCorpus, renderDifferentialHarness } from "../src/compiler/fuzz-gen.js";

describe("differential fuzz generator", () => {
  it("is deterministic, valid, warning-free and covers values, traps and control flow", () => {
    const first = generateDifferentialCorpus(20261226, 4, 10);
    const second = generateDifferentialCorpus(20261226, 4, 10);
    assert.deepEqual(first, second);
    assert.notEqual(generateDifferentialCorpus(7, 4, 10).contracts[0]?.source, first.contracts[0]?.source);

    assert.equal(first.stats.functions, 40);
    assert.equal(first.stats.cases, 120);
    assert.deepEqual(first.stats.kinds, { u32: 1, i64: 1, i128: 1, address: 1 });
    assert.ok(first.stats.traps > 0);
    let values = 0;
    let traps = 0;
    let source = "";
    let addressTraps = 0;
    for (const contract of first.contracts) {
      source += contract.source;
      const outcome = checkSource(contract.source, `${contract.name}.ts`);
      assert.deepEqual(outcome.diagnostics, []);
      assert.ok(outcome.ir);
      assert.equal(outcome.ir.name, contract.name);
      assert.equal(contract.functions.length, 10);
      for (const fn of contract.functions) {
        assert.equal(fn.cases.length, 3);
        for (const testCase of fn.cases) {
          assert.equal(testCase.args.length, 3);
          if (contract.kind === "address") {
            for (const arg of testCase.args.slice(0, 2)) {
              assert.ok(Number.isInteger(arg) && arg >= 0 && arg <= 3, `address id ${arg}`);
            }
            const n = testCase.args[2] as number;
            assert.ok(Number.isInteger(n) && n >= 0 && n < 6, `n ${n}`);
          } else if (contract.intType === "u32") {
            for (const arg of testCase.args) assert.ok(Number.isInteger(arg) && arg >= 0 && arg < 8);
          } else {
            // Signed contracts also get negative inputs.
            for (const arg of testCase.args) assert.ok(Number.isInteger(arg) && arg >= -3 && arg < 8);
          }
          if (testCase.outcome.kind === "trap") {
            traps += 1;
            if (contract.kind === "address") addressTraps += 1;
            continue;
          }
          values += 1;
          assert.ok(Number.isInteger(testCase.outcome.value));
          const { value, valueType } = testCase.outcome;
          if (valueType === "u32") assert.ok(value >= 0 && value <= 4_294_967_295);
          else if (valueType === "bool") assert.ok(value === 0 || value === 1);
          else if (valueType === "address") assert.ok(value >= 0 && value <= 3);
          else assert.ok(value >= -1_000_000 && value <= 1_000_000);
          if (contract.kind === "address") {
            assert.ok(valueType === "u32" || valueType === "bool" || valueType === "address");
          } else {
            assert.equal(valueType, contract.intType);
          }
        }
      }
    }
    assert.equal(traps + values, first.stats.cases);
    assert.ok(traps > 0 && values > 0);
    // Address contracts trap when a path reaches requireAuth() without mocked auths.
    assert.ok(addressTraps > 0);
    assert.match(source, /@instance a: u32;/);
    assert.match(source, /@instance a: i64;/);
    assert.match(source, /@instance a: i128;/);
    assert.match(source, /let v\d+: i64 = \d+n;/);
    assert.match(source, /while \(/);
    assert.match(source, /for \(const \w+ of this\.list\)/);
    assert.match(source, /break;/);
    assert.match(source, /continue;/);
    assert.match(source, /\.m\.set\(/);
    assert.match(source, /\.list\.push\(/);
    // Sibling branches sometimes reuse the same TypeScript local name (R4 rustName renaming).
    assert.match(source, /let (q\d+): u32 = [^\n]*\n[\s\S]{0,160}else \{\n\s*let \1: u32/);
    // Address contracts: comparisons with state and contractAddress(), address collections, auth.
    assert.match(source, /@persistent balances: Map<Address, u32>;/);
    assert.match(source, /@persistent roster: Vec<Address>;/);
    assert.match(source, /this\.owner\.requireAuth\(\);/);
    assert.match(source, /contractAddress\(\)/);
    assert.match(source, /this\.balances\.has\(/);
  });

  it("renders contracts the compiler emits as Rust", () => {
    const corpus = generateDifferentialCorpus(99, 1, 8);
    const outcome = checkSource(corpus.contracts[0]?.source ?? "", "fuzz.ts");
    assert.deepEqual(outcome.diagnostics, []);
    assert.ok(outcome.ir);
    assert.equal(corpus.stats.functions, 8);
    assert.equal(corpus.stats.cases, 24);
  });

  it("renders a host harness per contract kind", () => {
    const corpus = generateDifferentialCorpus(20261226, 4, 4);
    const [u32, i64, i128, address] = corpus.contracts;
    const u32Harness = renderDifferentialHarness(u32!);
    assert.match(u32Harness, /env\.mock_all_auths\(\);/);
    assert.match(u32Harness, /env\.register\(Fuzz0, \(\)\);/);
    assert.match(u32Harness, /client\.try_f0\(&[-\d]+u32, &[-\d]+u32, &[-\d]+u32\);/);
    const i64Harness = renderDifferentialHarness(i64!);
    assert.match(i64Harness, /client\.try_f0\(&[-\d]+i64, &[-\d]+i64, &[-\d]+i64\);/);
    assert.match(i64Harness, /assert_eq!\(value, [-\d]+i64,/);
    const i128Harness = renderDifferentialHarness(i128!);
    assert.match(i128Harness, /&[-\d]+i128/);
    const addressHarness = renderDifferentialHarness(address!);
    // Address contracts never mock auths: requireAuth() has to abort on the host.
    assert.doesNotMatch(addressHarness, /mock_all_auths/);
    assert.match(addressHarness, /let a0 = soroban_sdk::Address::generate\(&env\);/);
    assert.match(addressHarness, /let contract_id = env\.register\(Addr3, \(a0\.clone\(\),\)\);/);
    assert.match(addressHarness, /client\.try_g0\(&(a[0-2]|contract_id)\.clone\(\), &(a[0-2]|contract_id)\.clone\(\), &\d+u32\);/);
    assert.match(addressHarness, /expected a host trap/);
    assert.match(addressHarness, /assert_eq!\(value, (true|false|a[0-2]\.clone\(\)|contract_id\.clone\(\)|\d+u32), "Addr3\.g/);
  });
});
