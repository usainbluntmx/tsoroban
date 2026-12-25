// Compile property for CI: every contract accepted by `check` must produce Rust that compiles.
// Uses the shared cargo target dir so soroban-sdk is built once per job.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSource } from "../dist/src/compiler/check.js";
import { writeBuildProject } from "../dist/src/compiler/emit-rust.js";
import { PROPERTY_CONTRACTS } from "../dist/src/compiler/property-corpus.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const outRoot = join(root, "out", "property");
process.env.CARGO_TARGET_DIR ??= join(homedir(), ".cache", "tsoroban-target");

let stellarVersion;
try {
  stellarVersion = execFileSync("stellar", ["--version"], { encoding: "utf8" })
    .split("\n")[0]
    .split(/\s+/)[1];
} catch {
  console.error("property-check: the stellar CLI is required (STELLAR_CLI_VERSION for the SDK build)");
  process.exit(1);
}

rmSync(outRoot, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });

let failed = 0;
for (const contract of PROPERTY_CONTRACTS) {
  const outcome = checkSource(contract.source, `${contract.name}.ts`);
  const errors = outcome.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0 || !outcome.ir) {
    failed += 1;
    console.error(`✖ ${contract.name}: check rejected an accepted-corpus contract`);
    for (const error of errors) console.error(`  ${error.code} ${error.message}`);
    continue;
  }
  const project = writeBuildProject(outcome.ir, outRoot);
  try {
    execFileSync(
      "cargo",
      [
        "check",
        "--manifest-path",
        join(project.dir, "Cargo.toml"),
        "--target",
        "wasm32v1-none",
        "--lib",
        "--release",
      ],
      {
        cwd: project.dir,
        stdio: "pipe",
        env: { ...process.env, STELLAR_CLI_VERSION: stellarVersion },
      },
    );
    console.log(`ok ${contract.name}`);
  } catch (error) {
    failed += 1;
    const stderr = String(error && typeof error === "object" && "stderr" in error ? error.stderr : error);
    console.error(`✖ ${contract.name}: cargo check failed`);
    console.error(stderr.split("\n").slice(0, 25).join("\n"));
  }
}

if (failed > 0) {
  console.error(`${failed} of ${PROPERTY_CONTRACTS.length} property contract(s) failed`);
  process.exit(1);
}
console.log(`all ${PROPERTY_CONTRACTS.length} accepted contracts compile`);
