import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { parseTestSummary, testContract } from "../src/compiler/test.js";
import { contract, examplePath } from "./helpers.js";

function testsOf(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitTests(outcome.ir);
}

const PRELUDE = `interface P { owner: Address; score: u32; active: bool }
`;

describe("emit: generated Rust tests", () => {
  it("golden file tests/expected/registry-tests.rs matches examples/registry/registry.ts", () => {
    const file = examplePath("registry/registry.ts").pathname;
    const source = readFileSync(file, "utf8");
    const outcome = checkSource(source, file);
    assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
    assert.ok(outcome.ir);
    assert.equal(
      emitTests(outcome.ir),
      readFileSync(new URL("../../tests/expected/registry-tests.rs", import.meta.url), "utf8"),
    );
  });

  it("registers the contract, asserts the constructor state and smoke-calls every function", () => {
    const rust = testsOf(
      contract(
        `
  @instance limit: u32;
  @instance owner: Address;

  @constructor
  init(limit: u32, owner: Address): void {
    this.limit = limit;
    this.owner = owner;
  }

  ping(x: u32): bool {
    return x > this.limit;
  }
`,
      ),
    );
    assert.match(rust, /#!\[cfg\(test\)\]/);
    assert.match(rust, /fn c_registers_the_contract\(\)/);
    assert.match(rust, /env\.register\(C, \(0u32, soroban_sdk::Address::generate\(&env\),\)\)/);
    assert.match(rust, /let arg_0: u32 = 7u32;/);
    assert.match(rust, /let arg_1: soroban_sdk::Address = soroban_sdk::Address::generate\(&env\);/);
    assert.match(rust, /env\.register\(C, \(arg_0\.clone\(\), arg_1\.clone\(\),\)\)/);
    assert.match(
      rust,
      /assert_eq!\(\s+env\.storage\(\)\.instance\(\)\.get::<DataKey, u32>\(&DataKey::Limit\),\s+Some\(arg_0\.clone\(\)\)\s+\);/,
    );
    assert.match(
      rust,
      /get::<DataKey, soroban_sdk::Address>\(&DataKey::Owner\),\s+Some\(arg_1\.clone\(\)\)/,
    );
    assert.match(rust, /fn ping_accepts_default_arguments\(\)/);
    assert.match(rust, /let _ = client\.try_ping\(&0u32\);/);
  });

  it("registers a contract without a constructor with an empty argument tuple", () => {
    const rust = testsOf(contract(`\n  @instance x: u32;\n  get(): u32 { return this.x; }\n`));
    assert.match(rust, /env\.register\(C, \(\)\)/);
    assert.match(rust, /let _ = client\.try_get\(\);/);
    assert.match(rust, /use crate::\{C, CClient\};/);
    assert.doesNotMatch(rust, /DataKey/);
  });

  it("builds struct values and only checks presence for struct state", () => {
    const rust = testsOf(
      contract(
        `
  @persistent profile: P;

  @constructor
  init(profile: P): void {
    this.profile = profile;
  }

  read(p: P): u32 {
    return p.score;
  }
`,
        PRELUDE,
      ),
    );
    assert.match(
      rust,
      /let arg_0: crate::P = crate::P \{ owner: soroban_sdk::Address::generate\(&env\), score: 0u32, active: false \};/,
    );
    assert.match(
      rust,
      /assert!\(env\.storage\(\)\.persistent\(\)\.get::<DataKey, crate::P>\(&DataKey::Profile\)\.is_some\(\)\);/,
    );
    assert.match(rust, /fn read_accepts_default_arguments\(\)/);
  });

  it("uses try_ variants and never unwraps in smoke tests", () => {
    const rust = testsOf(
      contract(`
  @persistent m: Map<Address, i128>;
  @constructor
  init(): void {}
  put(owner: Address, amount: i128): void {
    owner.requireAuth();
    if (amount <= 0n) {
      throw Error.A;
    }
    this.m.set(owner, amount);
  }
`, "@error\nexport enum Error { A = 1 }\n"),
    );
    assert.match(rust, /let _ = client\.try_put\(&soroban_sdk::Address::generate\(&env\), &0i128\);/);
    assert.doesNotMatch(rust, /\.unwrap\(\)/);
  });

  it("keeps temporary state assertions on the temporary path", () => {
    const rust = testsOf(
      contract(`
  @temporary draft: u32;
  @constructor
  init(draft: u32): void { this.draft = draft; }
  get(): u32 { return this.draft; }
`),
    );
    assert.match(rust, /env\.storage\(\)\.temporary\(\)\.get::<DataKey, u32>\(&DataKey::Draft\)/);
  });
});

describe("cargo test runner", () => {
  it("parses the cargo test summary and sums multiple binaries", () => {
    const output = `
running 4 tests
test a ... ok
test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
running 2 tests
test result: ok. 2 passed; 0 failed; 0 ignored
`;
    assert.deepEqual(parseTestSummary(output), { passed: 6, failed: 0 });
    assert.equal(parseTestSummary("no tests here"), undefined);
  });

  it("runs the injected runner and reports ok only when tests pass", () => {
    const ok = testContract(
      contract(`\n  @instance x: u32;\n  get(): u32 { return this.x; }\n`),
      "inline.ts",
      {
        outRoot: "/tmp/tsoroban-rs-test",
        runner: () => ({
          status: 0,
          stdout: "test result: ok. 3 passed; 0 failed; 0 ignored",
          stderr: "",
        }),
      },
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.passed, 3);
    assert.equal(ok.failed, 0);

    const failing = testContract(
      contract(`\n  @instance x: u32;\n  get(): u32 { return this.x; }\n`),
      "inline.ts",
      {
        outRoot: "/tmp/tsoroban-rs-test",
        runner: () => ({
          status: 0,
          stdout: "test result: FAILED. 1 passed; 1 failed; 0 ignored",
          stderr: "",
        }),
      },
    );
    assert.equal(failing.ok, false);
    assert.equal(failing.failed, 1);

    const noTests = testContract(
      contract(`\n  @instance x: u32;\n  get(): u32 { return this.x; }\n`),
      "inline.ts",
      {
        outRoot: "/tmp/tsoroban-rs-test",
        runner: () => ({ status: 0, stdout: "test result: ok. 0 passed; 0 failed;", stderr: "" }),
      },
    );
    assert.equal(noTests.ok, false);
  });

  it("stops at diagnostics and explains a missing cargo", () => {
    const invalid = testContract("export const x = 1;", "inline.ts", {
      outRoot: "/tmp/tsoroban-rs-test",
      runner: () => {
        throw new Error("runner must not be called for invalid sources");
      },
    });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.diagnostics.some((d) => d.code === "TSB001"));

    const noCargo = testContract(
      contract(`\n  @instance x: u32;\n  get(): u32 { return this.x; }\n`),
      "inline.ts",
      {
        outRoot: "/tmp/tsoroban-rs-test",
        runner: () => {
          const error = new Error("spawn cargo ENOENT") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          return { status: null, stdout: "", stderr: "", error };
        },
      },
    );
    assert.equal(noCargo.ok, false);
    assert.match(noCargo.output ?? "", /cargo.*not found on PATH/);
  });
});
