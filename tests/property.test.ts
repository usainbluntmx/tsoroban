import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PROPERTY_CONTRACTS } from "../src/compiler/property-corpus.js";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";

describe("compile property corpus", () => {
  it("every corpus contract passes check with no errors and emits Rust", () => {
    assert.ok(PROPERTY_CONTRACTS.length >= 10);
    for (const contract of PROPERTY_CONTRACTS) {
      const outcome = checkSource(contract.source, `${contract.name}.ts`);
      const errors = outcome.diagnostics.filter((d) => d.severity === "error");
      assert.deepEqual(errors, [], `${contract.name}: ${errors.map((e) => e.code).join(",")}`);
      assert.ok(outcome.ir, contract.name);
      const { rust } = emitRust(outcome.ir);
      assert.ok(rust.includes("#[contractimpl]"), contract.name);
    }
  });
});
