import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { buildContract, type BuildOutcome, type BuildOptions } from "./build.js";

export interface StellarRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

export type StellarRunner = (args: string[], cwd: string) => StellarRunResult;

export interface DeployOptions {
  outRoot: string;
  network: string;
  source: string;
  alias?: string;
  /** Arguments passed to the contract constructor (the part after `--`). */
  ctorArgs: string[];
  runStellar?: boolean;
  runner?: StellarRunner;
  /** Rebuild the wasm even when the generated Rust is unchanged. */
  force?: boolean;
  /** Refuse to deploy on any validation warning. */
  denyWarnings?: boolean;
  /** Refuse to deploy on security warnings (TSB100, TSB103). */
  denyAuthWarnings?: boolean;
  /** Injectable for tests; defaults to the real buildContract. */
  buildRunner?: (source: string, file: string, options: BuildOptions) => BuildOutcome;
}

export interface DeployOutcome extends BuildOutcome {
  contractId?: string;
  /** Hash of the deploy transaction when the Stellar CLI prints its explorer link. */
  transactionHash?: string;
}

export const CONTRACT_ID_PATTERN = /^C[A-Z2-7]{55}$/;

/** The Stellar CLI links every submitted transaction as .../tx/<hash>. */
export const TX_HASH_PATTERN = /\/tx\/([0-9a-f]{64})\b/g;

export function parseTransactionHash(output: string): string | undefined {
  // A wasm new to the network takes two transactions, upload first and then deploy: the deploy
  // is the last link.
  return [...output.matchAll(TX_HASH_PATTERN)].at(-1)?.[1];
}

export function parseContractId(output: string): string | undefined {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] as string;
    if (CONTRACT_ID_PATTERN.test(line)) return line;
  }
  return undefined;
}

export function deployArgs(
  wasmPath: string,
  options: Pick<DeployOptions, "network" | "source" | "alias" | "ctorArgs">,
): string[] {
  const args = [
    "contract",
    "deploy",
    "--wasm",
    wasmPath,
    "--network",
    options.network,
    "--source",
    options.source,
  ];
  if (options.alias) args.push("--alias", options.alias);
  if (options.ctorArgs.length > 0) args.push("--", ...options.ctorArgs);
  return args;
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

function describeSpawnError(error: NodeJS.ErrnoException): string {
  return error.code === "ENOENT"
    ? "the Stellar CLI ('stellar') was not found on PATH; install it from https://github.com/stellar/stellar-cli"
    : error.message;
}

export function deployContract(
  source: string,
  file: string,
  options: DeployOptions,
): DeployOutcome {
  const runBuild = options.buildRunner ?? buildContract;
  const build = runBuild(source, file, {
    outRoot: options.outRoot,
    ...(options.runStellar === undefined ? {} : { runStellar: options.runStellar }),
    ...(options.force === true ? { force: true } : {}),
    ...(options.denyWarnings === true ? { denyWarnings: true } : {}),
    ...(options.denyAuthWarnings === true ? { denyAuthWarnings: true } : {}),
  });
  if (!build.ok || !build.wasmPath || !build.wasmSize || !build.wasmHash) {
    return build;
  }

  if (options.runStellar === false) {
    return build;
  }

  const runner = options.runner ?? defaultRunner;
  const wasmPath = resolve(build.wasmPath);
  const result = runner(deployArgs(wasmPath, options), resolve(options.outRoot));

  if (result.error) {
    return {
      ...build,
      ok: false,
      toolOutput: describeSpawnError(result.error),
    };
  }
  if (result.status !== 0) {
    return {
      ...build,
      ok: false,
      toolOutput: `${result.stdout}\n${result.stderr}`.trim(),
    };
  }

  const contractId = parseContractId(`${result.stdout}\n${result.stderr}`);
  if (!contractId) {
    return {
      ...build,
      ok: false,
      toolOutput: `deploy finished but no contract id was found in the output\n${result.stdout}\n${result.stderr}`.trim(),
    };
  }

  const transactionHash = parseTransactionHash(`${result.stdout}\n${result.stderr}`);
  return { ...build, ok: true, contractId, ...(transactionHash ? { transactionHash } : {}) };
}
