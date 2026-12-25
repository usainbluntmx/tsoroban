// Mutation check for generated missing-auth tests (contracts with and without throw):
// stripping require_auth() from the generated Rust must make every <fn>_without_auth_is_rejected
// test fail. Covers both error shapes (matches Err(Err(_)) vs result.is_err()) introduced for T3.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSource } from "../dist/src/compiler/check.js";
import { writeBuildProject } from "../dist/src/compiler/emit-rust.js";

const fixtures = [
  {
    name: "gate-with-throw",
    testName: "bump_without_auth_is_rejected",
    source: `@error
export enum Error { Bad = 1 }

@contract
export class Gate {
  @instance owner: Address;
  @instance count: u32;

  @constructor
  init(owner: Address): void {
    this.owner = owner;
  }

  @view
  peek(): u32 {
    return this.count;
  }

  bump(by: Address, amount: u32): u32 {
    by.requireAuth();
    if (by != this.owner) throw Error.Bad;
    this.count = this.count + amount;
    return this.count;
  }
}
`,
  },
  {
    name: "plain-no-throw",
    testName: "bump_without_auth_is_rejected",
    source: `@contract
export class Plain {
  @instance count: u32;

  @constructor
  init(): void {
    this.count = 0;
  }

  bump(by: Address): u32 {
    by.requireAuth();
    this.count = this.count + 1;
    return this.count;
  }
}
`,
  },
];

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
process.env.CARGO_TARGET_DIR ??= join(homedir(), ".cache", "tsoroban-target");

const runCargoTest = (cwd) => {
  const result = spawnSync("cargo", ["test"], { cwd, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
};

for (const fixture of fixtures) {
  const check = checkSource(fixture.source, `${fixture.name}.ts`);
  const errors = check.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0 || !check.ir) {
    console.error(`auth-mutation-check: ${fixture.name} does not pass check`, errors);
    process.exit(1);
  }
  const outRoot = join(root, "out", "auth-mutation", fixture.name);
  rmSync(outRoot, { recursive: true, force: true });
  const project = writeBuildProject(check.ir, outRoot, { tests: true });

  // 1. Baseline: the generated tests pass (smoke calls mock auth; the missing-auth test does not).
  const baseline = runCargoTest(project.dir);
  if (
    baseline.status !== 0 ||
    !baseline.output.includes(fixture.testName) ||
    !baseline.output.includes("test result: ok")
  ) {
    console.error(`auth-mutation-check: ${fixture.name} baseline cargo test failed`);
    console.error(baseline.output.split("\n").slice(-25).join("\n"));
    process.exit(1);
  }

  // 2. Mutant: remove every `.require_auth();` line. The missing-auth test must now fail.
  const libPath = join(project.dir, "src", "lib.rs");
  const original = readFileSync(libPath, "utf8");
  if (!original.includes("require_auth()")) {
    console.error(`auth-mutation-check: ${fixture.name} emitted no require_auth() calls`);
    process.exit(1);
  }
  const mutant = original.replace(/^[ \t]*[A-Za-z0-9_\.]+\.require_auth\(\);\n/gm, "");
  if (mutant === original || mutant.includes("require_auth()")) {
    console.error(`auth-mutation-check: ${fixture.name}: could not strip require_auth() calls`);
    process.exit(1);
  }
  writeFileSync(libPath, mutant);
  const mutated = runCargoTest(project.dir);
  if (mutated.status === 0) {
    console.error(
      `auth-mutation-check: ${fixture.name}: ${fixture.testName} still passed after removing require_auth()`,
    );
    process.exit(1);
  }
  if (!new RegExp(`${fixture.testName}.*FAILED`).test(mutated.output)) {
    console.error(
      `auth-mutation-check: ${fixture.name}: cargo test failed but not on ${fixture.testName}`,
    );
    console.error(mutated.output.split("\n").slice(-30).join("\n"));
    process.exit(1);
  }
  console.log(
    `ok: ${fixture.name}: ${fixture.testName} passes with auth and fails when require_auth() is removed`,
  );
}
