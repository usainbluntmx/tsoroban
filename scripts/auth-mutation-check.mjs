// Mutation check for generated auth tests: with requireAuth() stripped from the generated Rust,
// every <fn>_without_auth_is_rejected test must fail (S3). Runs on the host with the real SDK.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSource } from "../dist/src/compiler/check.js";
import { writeBuildProject } from "../dist/src/compiler/emit-rust.js";

const source = `@error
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
`;

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
process.env.CARGO_TARGET_DIR ??= join(homedir(), ".cache", "tsoroban-target");
const check = checkSource(source, "gate.ts");
const errors = check.diagnostics.filter((d) => d.severity === "error");
if (errors.length > 0 || !check.ir) {
  console.error("auth-mutation-check: fixture does not pass check", errors);
  process.exit(1);
}
const outRoot = join(root, "out", "auth-mutation");
rmSync(outRoot, { recursive: true, force: true });
const project = writeBuildProject(check.ir, outRoot, { tests: true });
const testName = "bump_without_auth_is_rejected";

const runCargoTest = () => {
  const result = spawnSync("cargo", ["test"], { cwd: project.dir, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
};

// 1. Baseline: the generated tests pass (with auth mocked for the smoke calls, no mock for the
// missing-auth test).
const baseline = runCargoTest();
if (baseline.status !== 0 || !baseline.output.includes(testName) || !baseline.output.includes("test result: ok")) {
  console.error("auth-mutation-check: baseline cargo test failed");
  console.error(baseline.output.split("\n").slice(-25).join("\n"));
  process.exit(1);
}

// 2. Mutant: remove every `.require_auth();` line from the generated contract. The missing-auth
// test must now fail (and the test binary must exit non-zero).
const libPath = join(project.dir, "src", "lib.rs");
const original = readFileSync(libPath, "utf8");
if (!original.includes("require_auth()")) {
  console.error("auth-mutation-check: fixture emitted no require_auth() calls");
  process.exit(1);
}
const mutant = original.replace(/^[ \t]*[A-Za-z0-9_\.]+\.require_auth\(\);\n/gm, "");
if (mutant === original || mutant.includes("require_auth()")) {
  console.error("auth-mutation-check: could not strip require_auth() calls");
  process.exit(1);
}
writeFileSync(libPath, mutant);
const mutated = runCargoTest();
if (mutated.status === 0) {
  console.error(`auth-mutation-check: ${testName} still passed after removing require_auth()`);
  process.exit(1);
}
if (!new RegExp(`${testName}.*FAILED`).test(mutated.output)) {
  console.error(`auth-mutation-check: cargo test failed but not on ${testName}`);
  console.error(mutated.output.split("\n").slice(-30).join("\n"));
  process.exit(1);
}
console.log(`ok: ${testName} passes with auth and fails when require_auth() is removed`);
