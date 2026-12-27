// Generates site/assets/data.js from the repository: example sources + emitted Rust + line maps,
// and the verified testnet rows parsed from the README table.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSource } from "../dist/src/compiler/check.js";
import { emitRust } from "../dist/src/compiler/emit-rust.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "site", "assets", "data.js");
mkdirSync(dirname(out), { recursive: true });

// examples shown in the sandbox
const EXAMPLE_IDS = ["token", "escrow", "staking"];

const examples = EXAMPLE_IDS.map((id) => {
  const file = `examples/${id}/${id}.ts`;
  const source = readFileSync(join(root, file), "utf8");
  const outcome = checkSource(source, file);
  if (!outcome.ir) throw new Error(`${file}: ${outcome.diagnostics.map((d) => d.code).join(", ")}`);
  const { rust, lineMap } = emitRust(outcome.ir);
  return { id, file, source, rust, lines: rust.split("\n").length, lineMap };
});

// verified testnet rows (README "Verified testnet deployments" table)
const readme = readFileSync(join(root, "README.md"), "utf8");
const rowPattern = /^\| ([A-Z][A-Za-z]+) \| `examples\/[a-z]+\/[a-z]+\.ts` \| ([\d,]+) B \| `([0-9a-f]{64})` \| `(C[A-Z2-7]{55})` \|$/;
const contracts = [];
for (const line of readme.split("\n")) {
  const match = rowPattern.exec(line);
  if (!match) continue;
  contracts.push({
    name: match[1],
    bytes: Number(match[2].replace(/,/g, "")),
    sha256: match[3],
    contract: match[4],
  });
}
if (contracts.length !== 9) throw new Error(`expected 9 testnet rows in README, found ${contracts.length}`);

const payload = {
  version: "0.1.2",
  examples,
  contracts,
  counts: { compilerTests: 678, rustTests: 157 },
};
writeFileSync(out, `window.TSOROBAN_DATA = ${JSON.stringify(payload)};\n`);
console.log(
  `wrote ${out} (${(JSON.stringify(payload).length / 1024).toFixed(1)} kB, ${examples.length} examples, ${contracts.length} contracts)`,
);
