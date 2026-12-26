import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildContract, type BuildOutcome, type BuildOptions } from "../compiler/build.js";
import { checkSource } from "../compiler/check.js";
import { CONTRACT_ID_PATTERN, deployContract, type StellarRunner } from "../compiler/deploy.js";
import { explainDiagnostic, listDiagnosticCodes } from "../compiler/explain.js";
import { testContract } from "../compiler/test.js";
import { formatDiagnostic, hasErrors } from "../diagnostics.js";

const NETWORKS = new Set(["testnet", "mainnet", "futurenet", "localnet"]);

/** Directory of the installed package (or repo root during development). */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface ToolDeps {
  /** Injectable Stellar CLI runner for tests. */
  runner?: StellarRunner;
  /** Injectable build step for deploy tests. */
  buildRunner?: (source: string, file: string, options: BuildOptions) => BuildOutcome;
  cwd?: string;
}

const defaultRunner: StellarRunner = (args, cwd) => {
  const result = spawnSync("stellar", args, { encoding: "utf8", cwd });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error as NodeJS.ErrnoException } : {}),
  };
};

function spawnErrorMessage(error: NodeJS.ErrnoException): string {
  return error.code === "ENOENT"
    ? "the Stellar CLI ('stellar') was not found on PATH; install it from https://github.com/stellar/stellar-cli"
    : error.message;
}

function requireNetwork(network: string): void {
  if (!NETWORKS.has(network)) {
    throw new Error(
      `unknown network '${network}' (expected testnet, mainnet, futurenet or localnet)`,
    );
  }
}

// ---------- source input ----------

export interface SourceInput {
  /** TypeScript contract text. Takes precedence over `file`. */
  code?: string;
  /** Path to a .ts file on the machine running the MCP server. */
  file?: string;
}

function resolveSource(input: SourceInput): { source: string; file: string } {
  if (typeof input.code === "string" && input.code.length > 0) {
    return { source: input.code, file: input.file ?? "contract.ts" };
  }
  if (typeof input.file === "string" && input.file.length > 0) {
    return { source: readFileSync(input.file, "utf8"), file: input.file };
  }
  throw new Error(
    "provide either 'code' (the TypeScript text) or 'file' (a path on the server machine)",
  );
}

// ---------- check ----------

export interface CheckToolResult {
  ok: boolean;
  diagnostics: string[];
}

export function runCheckTool(input: SourceInput): CheckToolResult {
  const { source, file } = resolveSource(input);
  const outcome = checkSource(source, file);
  return {
    ok: !hasErrors(outcome.diagnostics),
    diagnostics: outcome.diagnostics.map(formatDiagnostic),
  };
}

// ---------- build ----------

export interface BuildToolInput extends SourceInput {
  out?: string;
  includeRust?: boolean;
  /** Set to false to only emit the Rust project without running cargo/Stellar CLI. */
  compile?: boolean;
  /** Allow validation warnings (TSB100/TSB103) instead of refusing the build. */
  allowWarnings?: boolean;
}

export interface BuildToolResult {
  ok: boolean;
  diagnostics: string[];
  wasmPath?: string;
  wasmSize?: number;
  wasmHash?: string;
  rust?: string;
  toolOutput?: string;
}

function buildFields(
  outcome: BuildOutcome,
  includeRust: boolean,
): Pick<BuildToolResult, "wasmPath" | "wasmSize" | "wasmHash" | "rust" | "toolOutput"> {
  return {
    ...(outcome.wasmPath && outcome.wasmSize !== undefined ? { wasmPath: outcome.wasmPath } : {}),
    ...(outcome.wasmSize !== undefined ? { wasmSize: outcome.wasmSize } : {}),
    ...(outcome.wasmHash ? { wasmHash: outcome.wasmHash } : {}),
    ...(includeRust && outcome.rust ? { rust: outcome.rust } : {}),
    ...(outcome.toolOutput ? { toolOutput: outcome.toolOutput.slice(0, 4000) } : {}),
  };
}

export function runBuildTool(input: BuildToolInput): BuildToolResult {
  const { source, file } = resolveSource(input);
  const outcome = buildContract(source, file, {
    outRoot: input.out ?? "out",
    ...(input.compile === false ? { runStellar: false } : {}),
    ...(input.allowWarnings === true ? {} : { denyAuthWarnings: true }),
  });
  return {
    ok: outcome.ok,
    diagnostics: outcome.diagnostics.map(formatDiagnostic),
    ...buildFields(outcome, input.includeRust === true),
  };
}

// ---------- deploy ----------

export interface DeployToolInput extends SourceInput {
  network: string;
  /** Stellar CLI identity (alias in the local keystore) that signs the deploy. */
  identity: string;
  alias?: string;
  /** Arguments passed to the contract constructor (the part after `--`). */
  ctorArgs?: string[];
  out?: string;
  includeRust?: boolean;
  /** Allow validation warnings (TSB100/TSB103) instead of refusing the deploy. */
  allowWarnings?: boolean;
}

export interface DeployToolResult extends BuildToolResult {
  contractId?: string;
  /** Hash of the deploy transaction, when the Stellar CLI prints it. */
  transactionHash?: string;
}

export function runDeployTool(input: DeployToolInput, deps: ToolDeps = {}): DeployToolResult {
  requireNetwork(input.network);
  if (input.identity.trim().length === 0) {
    throw new Error("'identity' is required: a Stellar CLI identity that signs the deploy");
  }
  const { source, file } = resolveSource(input);
  const outcome = deployContract(source, file, {
    outRoot: input.out ?? "out",
    network: input.network,
    source: input.identity,
    ...(input.alias ? { alias: input.alias } : {}),
    ctorArgs: input.ctorArgs ?? [],
    ...(deps.runner ? { runner: deps.runner } : {}),
    ...(deps.buildRunner ? { buildRunner: deps.buildRunner } : {}),
    ...(input.allowWarnings === true ? {} : { denyAuthWarnings: true }),
  });
  return {
    ok: outcome.ok,
    diagnostics: outcome.diagnostics.map(formatDiagnostic),
    ...buildFields(outcome, input.includeRust === true),
    ...(outcome.contractId ? { contractId: outcome.contractId } : {}),
    ...(outcome.transactionHash ? { transactionHash: outcome.transactionHash } : {}),
  };
}

// ---------- test ----------

export interface TestToolInput extends SourceInput {
  out?: string;
}

export interface TestToolResult {
  ok: boolean;
  diagnostics: string[];
  passed?: number;
  failed?: number;
  output?: string;
}

export function runTestTool(input: TestToolInput, deps: ToolDeps = {}): TestToolResult {
  const { source, file } = resolveSource(input);
  const outcome = testContract(source, file, {
    outRoot: input.out ?? "out",
    ...(deps.runner ? { runner: deps.runner } : {}),
  });
  return {
    ok: outcome.ok,
    diagnostics: outcome.diagnostics.map(formatDiagnostic),
    ...(outcome.passed !== undefined ? { passed: outcome.passed } : {}),
    ...(outcome.failed !== undefined ? { failed: outcome.failed } : {}),
    ...(outcome.output ? { output: outcome.output.slice(0, 4000) } : {}),
  };
}

// ---------- invoke ----------

export interface InvokeToolInput {
  contractId: string;
  fn: string;
  args?: Record<string, string | number | boolean>;
  network: string;
  /** Stellar CLI identity used as the simulation source; it signs when `send` is true. */
  identity: string;
  send?: boolean;
}

export interface InvokeToolResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

const ALIAS_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const FN_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function invokeArgs(input: InvokeToolInput): string[] {
  const args = ["contract", "invoke", "--id", input.contractId, "--network", input.network];
  if (input.send === true) {
    args.push("--send=yes");
  }
  args.push("--source", input.identity);
  args.push("--", input.fn);
  for (const [key, value] of Object.entries(input.args ?? {})) {
    args.push(`--${key}`, String(value));
  }
  return args;
}

export function runInvokeTool(input: InvokeToolInput, deps: ToolDeps = {}): InvokeToolResult {
  requireNetwork(input.network);
  if (input.identity.trim().length === 0) {
    throw new Error("'identity' is required: a Stellar CLI identity used as the simulation source");
  }
  if (!CONTRACT_ID_PATTERN.test(input.contractId) && !ALIAS_PATTERN.test(input.contractId)) {
    throw new Error(`'${input.contractId}' is neither a contract id (C...) nor a valid alias`);
  }
  if (!FN_PATTERN.test(input.fn)) {
    throw new Error(`'${input.fn}' is not a valid contract function name`);
  }
  const runner = deps.runner ?? defaultRunner;
  const result = runner(invokeArgs(input), deps.cwd ?? process.cwd());
  if (result.error) {
    return { ok: false, stdout: result.stdout, stderr: result.stderr, error: spawnErrorMessage(result.error) };
  }
  return {
    ok: result.status === 0,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  };
}

// ---------- reference material ----------

export function languageReference(): string {
  const file = join(PACKAGE_ROOT, "docs", "language.md");
  return readFileSync(file, "utf8");
}

export interface ExampleInfo {
  name: string;
  file: string;
}

export function listExamples(): ExampleInfo[] {
  const dir = join(PACKAGE_ROOT, "examples");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => ({ name, file: join(dir, name, `${name}.ts`) }))
    .filter((example) => existsSync(example.file));
}

export function exampleSource(name: string): { name: string; source: string } {
  if (!/^[a-z0-9-]+$/.test(name)) {
    throw new Error(`unknown example '${name}'`);
  }
  const file = join(PACKAGE_ROOT, "examples", name, `${name}.ts`);
  if (!existsSync(file)) {
    throw new Error(
      `unknown example '${name}'; available: ${listExamples().map((example) => example.name).join(", ")}`,
    );
  }
  return { name, source: readFileSync(file, "utf8") };
}

// ---------- explain ----------

export type ExplainToolResult =
  | { ok: true; code: string; title: string; meaning: string; hints: string[] }
  | { ok: false; error: string; knownCodes: string[] };

export function runExplainTool(code: string): ExplainToolResult {
  const entry = explainDiagnostic(code);
  if (!entry) {
    return {
      ok: false,
      error: `unknown diagnostic code '${code}'`,
      knownCodes: listDiagnosticCodes(),
    };
  }
  return { ok: true, ...entry };
}
