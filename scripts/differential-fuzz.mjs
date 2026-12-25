// Differential fuzz check (suggested in review round 5, extended in review 6): deterministic
// random contracts mixing integer arithmetic (u32, i64, i128, including overflow/underflow and
// division by zero traps), state, Map, Vec, loops, break/continue and sibling local names, plus
// Address contracts (equality against state and contractAddress(), Map<Address, u32>,
// Vec<Address> and requireAuth() on the stored owner with no mocked auths). The JavaScript
// reference model in fuzz-gen.ts / fuzz-addr.ts predicts every call; this script compiles the
// contracts and compares all 3 inputs per function on the Soroban host (fresh contract per call).
// Any difference fails cargo test and the script.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSource } from "../dist/src/compiler/check.js";
import { writeBuildProject } from "../dist/src/compiler/emit-rust.js";
import { generateDifferentialCorpus, renderDifferentialHarness } from "../dist/src/compiler/fuzz-gen.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
process.env.CARGO_TARGET_DIR ??= join(homedir(), ".cache", "tsoroban-target");
const seed = Number(process.env.FUZZ_SEED ?? 20261226);
const contractCount = Number(process.env.FUZZ_CONTRACTS ?? 8);
const functionsPerContract = Number(process.env.FUZZ_FUNCTIONS ?? 30);

const corpus = generateDifferentialCorpus(seed, contractCount, functionsPerContract);
const outRoot = join(root, "out", "differential-fuzz");
rmSync(outRoot, { recursive: true, force: true });
mkdirSync(outRoot, { recursive: true });

let checkedTraps = 0;
let checkedValues = 0;
for (const contract of corpus.contracts) {
  const check = checkSource(contract.source, `${contract.name}.ts`);
  const errors = check.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0 || !check.ir) {
    console.error(`differential-fuzz: ${contract.name} does not pass check`);
    for (const error of errors) console.error(`  ${error.code} ${error.message}`);
    writeFileSync(join(outRoot, `${contract.name}.debug.ts`), contract.source);
    process.exit(1);
  }
  const warnings = check.diagnostics.filter((d) => d.severity === "warning");
  if (warnings.length > 0) {
    console.error(`differential-fuzz: ${contract.name} produced warnings`, warnings);
    process.exit(1);
  }
  const project = writeBuildProject(check.ir, outRoot, { tests: true });
  writeFileSync(join(project.dir, "src", "tests.rs"), renderDifferentialHarness(contract));
  const started = Date.now();
  const result = spawnSync("cargo", ["test", "differential_host_matches_model"], {
    cwd: project.dir,
    encoding: "utf8",
    env: { ...process.env, RUSTFLAGS: `${process.env.RUSTFLAGS ?? ""} -Awarnings` },
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0 || !output.includes("differential_host_matches_model") || !output.includes("test result: ok")) {
    console.error(`differential-fuzz: ${contract.name} host comparison failed`);
    console.error(output.split("\n").slice(-40).join("\n"));
    process.exit(1);
  }
  for (const fn of contract.functions) {
    for (const testCase of fn.cases) {
      if (testCase.outcome.kind === "trap") checkedTraps += 1;
      else checkedValues += 1;
    }
  }
  console.log(
    `ok ${contract.name} (${contract.kind === "address" ? "address" : contract.intType}): ${contract.functions.length} functions, ${contract.functions.length * 3} cases (${Date.now() - started} ms)`,
  );
}
const requiredKinds = ["u32", "i64", "i128", "address"];
if (contractCount >= 4 && requiredKinds.some((kind) => !corpus.stats.kinds[kind])) {
  console.error("differential-fuzz: corpus must cover u32, i64, i128 and address contracts", corpus.stats.kinds);
  process.exit(1);
}
if (corpus.stats.traps === 0 || checkedValues === 0) {
  console.error("differential-fuzz: corpus did not cover both values and traps", corpus.stats);
  process.exit(1);
}
if (checkedTraps + checkedValues !== corpus.stats.cases) {
  console.error("differential-fuzz: case count mismatch", { checkedTraps, checkedValues, stats: corpus.stats });
  process.exit(1);
}
console.log(
  `differential fuzz (seed ${seed}): ${corpus.stats.functions} functions across ${JSON.stringify(corpus.stats.kinds)}, ${corpus.stats.cases} host executions (${checkedTraps} traps, ${checkedValues} values), 0 differences`,
);
