import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { hasErrors, type Diagnostic } from "../diagnostics.js";
import { checkSource } from "./check.js";
import { emitRust, sha256, writeBuildProject } from "./emit-rust.js";
import { readFileSync } from "node:fs";

export interface BuildOutcome {
  diagnostics: Diagnostic[];
  ok: boolean;
  rust?: string;
  wasmPath?: string;
  wasmSize?: number;
  wasmHash?: string;
  toolOutput?: string;
}

export interface BuildOptions {
  outRoot: string;
  /** Run the Stellar CLI. Tests can disable it to only write the project files. */
  runStellar?: boolean;
}

export function buildContract(source: string, file: string, options: BuildOptions): BuildOutcome {
  const check = checkSource(source, file);
  if (hasErrors(check.diagnostics) || !check.ir) {
    return { diagnostics: check.diagnostics, ok: false };
  }

  const ir = check.ir;
  const { rust } = emitRust(ir);
  const project = writeBuildProject(ir, options.outRoot);

  if (options.runStellar === false) {
    return {
      diagnostics: check.diagnostics,
      ok: true,
      rust,
      wasmPath: project.wasmPath,
    };
  }

  const manifest = resolve(project.dir, "Cargo.toml");
  const result = spawnSync(
    "stellar",
    ["contract", "build", "--manifest-path", manifest, "--out-dir", resolve(project.dir)],
    { encoding: "utf8", cwd: project.dir },
  );

  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    const hint =
      code === "ENOENT"
        ? "the Stellar CLI ('stellar') was not found on PATH; install it from https://github.com/stellar/stellar-cli"
        : result.error.message;
    return { diagnostics: check.diagnostics, ok: false, rust, toolOutput: hint };
  }

  if (result.status !== 0) {
    return {
      diagnostics: check.diagnostics,
      ok: false,
      rust,
      toolOutput: `${result.stdout}\n${result.stderr}`.trim(),
    };
  }

  const wasmPath = resolve(project.dir, `${project.name}.wasm`);
  const fallback = project.wasmPath;
  const finalPath = existsSync(wasmPath) ? wasmPath : fallback;
  if (!existsSync(finalPath)) {
    return {
      diagnostics: check.diagnostics,
      ok: false,
      rust,
      toolOutput: `build finished but no wasm was found at ${finalPath}\n${result.stdout}\n${result.stderr}`.trim(),
    };
  }

  const bytes = readFileSync(finalPath);
  return {
    diagnostics: check.diagnostics,
    ok: true,
    rust,
    wasmPath: finalPath,
    wasmSize: statSync(finalPath).size,
    wasmHash: sha256(bytes),
    toolOutput: result.stdout.trim(),
  };
}
