// Bundles the compiler (checkSource + emitRust) for the browser.
// Usage: node site/build-compiler.mjs   (needs dist/ built: npm run build)
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const site = dirname(fileURLToPath(import.meta.url));
const repo = join(site, "..");
const entry = join(site, ".compiler-entry.js");

import { writeFileSync, unlinkSync } from "node:fs";
writeFileSync(
  entry,
  [
    `export { checkSource } from "../dist/src/compiler/check.js";`,
    `export { emitRust } from "../dist/src/compiler/emit-rust.js";`,
    "",
  ].join("\n"),
);

try {
  execFileSync(
    "npx",
    [
      "-y",
      "esbuild@0.25.10",
      entry,
      "--bundle",
      "--format=iife",
      "--global-name=TsorobanCompiler",
      "--minify",
      `--outfile=${join(site, "assets", "compiler.js")}`,
      `--alias:node:fs=${join(site, "shims", "fs.js")}`,
      `--alias:node:path=${join(site, "shims", "path.js")}`,
      `--alias:node:crypto=${join(site, "shims", "crypto.js")}`,
    ],
    { cwd: repo, stdio: "inherit" },
  );
} finally {
  unlinkSync(entry);
}
