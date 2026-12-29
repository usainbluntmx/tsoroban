// Runs tests/host/sep41.rs against the generated Rust of examples/sep41 on the Soroban host:
// the ten SEP-41 methods called through soroban-sdk's TokenClient, their events, the failures the
// standard asks for and who has to sign each call.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSource } from "../dist/src/compiler/check.js";
import { writeBuildProject } from "../dist/src/compiler/emit-rust.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
process.env.CARGO_TARGET_DIR ??= join(homedir(), ".cache", "tsoroban-target");

const check = checkSource(readFileSync(join(root, "examples/sep41/sep41.ts"), "utf8"), "sep41.ts");
if (check.diagnostics.length > 0 || !check.ir) {
  console.error("sep41-check: the example does not pass check", check.diagnostics);
  process.exit(1);
}
const outRoot = join(root, "out", "sep41-check");
rmSync(outRoot, { recursive: true, force: true });
const project = writeBuildProject(check.ir, outRoot, { tests: true });
const hostTests = readFileSync(join(root, "tests/host/sep41.rs"), "utf8");
appendFileSync(join(project.dir, "src", "tests.rs"), `\n${hostTests}`);

const expected = (hostTests.match(/#\[test\]/g) ?? []).length;
const result = spawnSync("cargo", ["test", "tests::sep41::"], { cwd: project.dir, encoding: "utf8" });
const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
if (result.status !== 0 || !output.includes(`test result: ok. ${expected} passed`)) {
  console.error("sep41-check: the host tests failed");
  console.error(output.split("\n").slice(-60).join("\n"));
  process.exit(1);
}
console.log(`ok: examples/sep41 passes ${expected} host tests through soroban-sdk's TokenClient`);
