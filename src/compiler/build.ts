import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { hasErrors, type Diagnostic } from "../diagnostics.js";
import { VERSION } from "../version.js";
import { checkSource } from "./check.js";
import { emitRust, sha256, writeBuildProject } from "./emit-rust.js";

export interface BuildOutcome {
  diagnostics: Diagnostic[];
  ok: boolean;
  rust?: string;
  wasmPath?: string;
  wasmSize?: number;
  wasmHash?: string;
  toolOutput?: string;
}

export interface BuildToolResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

export type BuildToolRunner = (manifest: string, cwd: string) => BuildToolResult;

export interface BuildOptions {
  outRoot: string;
  /** Run the Stellar CLI. Tests can disable it to only write the project files. */
  runStellar?: boolean;
  /** Ignore the cached build stamp and always run `stellar contract build`. */
  force?: boolean;
  /** Refuse to build on any validation warning. */
  denyWarnings?: boolean;
  /** Refuse to build on security warnings (TSB100, TSB103); advisory warnings such as TSB101 pass. */
  denyAuthWarnings?: boolean;
  /** Injectable Stellar CLI runner for tests. */
  runner?: BuildToolRunner;
}

const STAMP_FILE = ".tsoroban-build.json";

interface BuildStamp {
  version: string;
  rustHash: string;
  /** Hashes of the generated cargo project files that also affect the wasm. */
  cargoTomlHash: string;
  cargoLockHash: string;
  toolchainHash: string;
  wasmFile: string;
  wasmSize: number;
  wasmHash: string;
}

const defaultRunner: BuildToolRunner = (manifest, cwd) => {
  const result = spawnSync(
    "stellar",
    ["contract", "build", "--manifest-path", manifest, "--out-dir", resolve(cwd)],
    { encoding: "utf8", cwd },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error as NodeJS.ErrnoException } : {}),
  };
};

function readStamp(dir: string): BuildStamp | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, STAMP_FILE), "utf8")) as Partial<BuildStamp>;
    if (
      typeof parsed.version === "string" &&
      typeof parsed.rustHash === "string" &&
      typeof parsed.cargoTomlHash === "string" &&
      typeof parsed.cargoLockHash === "string" &&
      typeof parsed.toolchainHash === "string" &&
      typeof parsed.wasmFile === "string" &&
      typeof parsed.wasmSize === "number" &&
      typeof parsed.wasmHash === "string"
    ) {
      return parsed as BuildStamp;
    }
  } catch {
    // no stamp yet, or unreadable: fall through to a real build
  }
  return undefined;
}

export function buildContract(source: string, file: string, options: BuildOptions): BuildOutcome {
  const check = checkSource(source, file);
  if (hasErrors(check.diagnostics) || !check.ir) {
    return { diagnostics: check.diagnostics, ok: false };
  }
  const warnings = check.diagnostics.filter((d) => d.severity === "warning");
  const authWarnings = warnings.filter((d) => d.code === "TSB100" || d.code === "TSB103");
  const gatedByAuth = options.denyAuthWarnings === true && authWarnings.length > 0;
  if ((options.denyWarnings === true && warnings.length > 0) || gatedByAuth) {
    const hint =
      options.denyWarnings === true && warnings.length > 0
        ? "fix them or drop --deny-warnings"
        : "fix them, or pass --allow-warnings to override the mainnet/MCP gate (allowWarnings on the MCP tools)";
    return {
      diagnostics: check.diagnostics,
      ok: false,
      toolOutput: `refusing to build: validation produced ${gatedByAuth ? "security warnings (TSB100/TSB103)" : "warnings"}; ${hint}`,
    };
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

  const rustHash = sha256(Buffer.from(rust, "utf8"));
  const projectHashes = {
    cargoTomlHash: sha256(Buffer.from(readFileSync(join(project.dir, "Cargo.toml")))),
    cargoLockHash: sha256(Buffer.from(readFileSync(join(project.dir, "Cargo.lock")))),
    toolchainHash: sha256(Buffer.from(readFileSync(join(project.dir, "rust-toolchain.toml")))),
  };

  // Fast path: the generated Rust and cargo project files are byte-identical to the last
  // successful build and the wasm still matches the recorded hash.
  if (options.force !== true) {
    const stamp = readStamp(project.dir);
    if (
      stamp &&
      stamp.version === VERSION &&
      stamp.rustHash === rustHash &&
      stamp.cargoTomlHash === projectHashes.cargoTomlHash &&
      stamp.cargoLockHash === projectHashes.cargoLockHash &&
      stamp.toolchainHash === projectHashes.toolchainHash
    ) {
      const cachedPath = join(project.dir, stamp.wasmFile);
      if (existsSync(cachedPath)) {
        const bytes = readFileSync(cachedPath);
        if (bytes.length === stamp.wasmSize && sha256(bytes) === stamp.wasmHash) {
          return {
            diagnostics: check.diagnostics,
            ok: true,
            rust,
            wasmPath: cachedPath,
            wasmSize: stamp.wasmSize,
            wasmHash: stamp.wasmHash,
            toolOutput: "cached build: generated Rust and wasm are unchanged (use --force to rebuild)",
          };
        }
      }
    }
  }

  const manifest = resolve(project.dir, "Cargo.toml");
  const runner = options.runner ?? defaultRunner;
  const result = runner(manifest, project.dir);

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
  const wasmSize = statSync(finalPath).size;
  const wasmHash = sha256(bytes);
  const stamp: BuildStamp = {
    version: VERSION,
    rustHash,
    ...projectHashes,
    wasmFile: relative(project.dir, finalPath),
    wasmSize,
    wasmHash,
  };
  try {
    writeFileSync(join(project.dir, STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`, "utf8");
  } catch {
    // a read-only project directory should not fail the build
  }
  return {
    diagnostics: check.diagnostics,
    ok: true,
    rust,
    wasmPath: finalPath,
    wasmSize,
    wasmHash,
    toolOutput: result.stdout.trim(),
  };
}
