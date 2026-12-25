import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { generateDifferentialCorpus } from "../src/compiler/fuzz-gen.js";

describe("differential fuzz generator", () => {
  it("is deterministic, valid, warning-free and covers values, traps and control flow", () => {
    const first = generateDifferentialCorpus(20261226, 2, 10);
    const second = generateDifferentialCorpus(20261226, 2, 10);
    assert.deepEqual(first, second);
    assert.notEqual(generateDifferentialCorpus(7, 2, 10).contracts[0]?.source, first.contracts[0]?.source);

    assert.equal(first.stats.functions, 20);
    assert.equal(first.stats.cases, 60);
    assert.ok(first.stats.traps > 0);
    let values = 0;
    let traps = 0;
    let source = "";
    for (const contract of first.contracts) {
      source += contract.source;
      const outcome = checkSource(contract.source, `${contract.name}.ts`);
      assert.deepEqual(outcome.diagnostics, []);
      assert.ok(outcome.ir);
      assert.equal(contract.functions.length, 10);
      for (const fn of contract.functions) {
        assert.equal(fn.cases.length, 3);
        for (const testCase of fn.cases) {
          assert.equal(testCase.args.length, 3);
          for (const arg of testCase.args) assert.ok(Number.isInteger(arg) && arg >= 0 && arg < 8);
          if (testCase.outcome.kind === "trap") traps += 1;
          else {
            values += 1;
            assert.ok(Number.isInteger(testCase.outcome.value));
            assert.ok(testCase.outcome.value >= 0 && testCase.outcome.value <= 4_294_967_295);
          }
        }
      }
    }
    assert.equal(traps + values, first.stats.cases);
    assert.ok(traps > 0 && values > 0);
    assert.match(source, /while \(/);
    assert.match(source, /for \(const \w+ of this\.list\)/);
    assert.match(source, /break;/);
    assert.match(source, /continue;/);
    assert.match(source, /\.m\.set\(/);
    assert.match(source, /\.list\.push\(/);
    // Sibling branches sometimes reuse the same TypeScript local name (R4 rustName renaming).
    assert.match(source, /let (q\d+): u32 = [^\n]*\n[\s\S]{0,160}else \{\n\s*let \1: u32/);
  });

  it("renders contracts the compiler emits as Rust", () => {
    const corpus = generateDifferentialCorpus(99, 1, 8);
    const outcome = checkSource(corpus.contracts[0]?.source ?? "", "fuzz.ts");
    assert.deepEqual(outcome.diagnostics, []);
    assert.ok(outcome.ir);
    assert.equal(corpus.stats.functions, 8);
    assert.equal(corpus.stats.cases, 24);
  });
});
