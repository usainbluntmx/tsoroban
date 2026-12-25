import { execFile, spawnSync } from "node:child_process";

export interface DoctorCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

export type DoctorRunner = (command: string, args: string[]) => DoctorCommandResult;

export type AsyncDoctorRunner = (command: string, args: string[]) => Promise<DoctorCommandResult>;

export interface DoctorCheck {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

export const MINIMUM_NODE: [number, number] = [22, 12];

export function defaultDoctorRunner(command: string, args: string[]): DoctorCommandResult {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return {
    ok: !result.error && result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error as NodeJS.ErrnoException } : {}),
  };
}

export function defaultDoctorRunnerAsync(
  command: string,
  args: string[],
): Promise<DoctorCommandResult> {
  return new Promise((resolvePromise) => {
    execFile(command, args, { encoding: "utf8" }, (error, stdout, stderr) => {
      resolvePromise({
        ok: error === null || error === undefined,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
        ...(error ? { error: error as NodeJS.ErrnoException } : {}),
      });
    });
  });
}

function meetsNode(version: string, minimum: [number, number]): boolean {
  const parts = version.replace(/^v/, "").split(".");
  const major = Number.parseInt(parts[0] ?? "0", 10);
  const minor = Number.parseInt(parts[1] ?? "0", 10);
  if (Number.isNaN(major) || Number.isNaN(minor)) return false;
  return major > minimum[0] || (major === minimum[0] && minor >= minimum[1]);
}

function firstLine(result: DoctorCommandResult): string {
  const line = result.stdout.trim().split("\n")[0] ?? "";
  return line.length > 0 ? line : result.stderr.trim().split("\n")[0] ?? "";
}

interface ProbeResults {
  cargo: DoctorCommandResult;
  rustup: DoctorCommandResult;
  stellar: DoctorCommandResult;
  rustfmt: DoctorCommandResult;
}

function assembleReport(nodeVersion: string, results: ProbeResults): DoctorReport {
  const checks: DoctorCheck[] = [];

  const nodeOk = meetsNode(nodeVersion, MINIMUM_NODE);
  checks.push({
    name: "node",
    ok: nodeOk,
    required: true,
    detail: `v${nodeVersion.replace(/^v/, "")} (needs >= ${MINIMUM_NODE[0]}.${MINIMUM_NODE[1]}.0)`,
    ...(nodeOk ? {} : { hint: "install Node.js 22.12 or newer from https://nodejs.org" }),
  });

  const cargo = results.cargo;
  checks.push({
    name: "cargo",
    ok: cargo.ok,
    required: true,
    detail: cargo.ok ? firstLine(cargo) : "not found",
    ...(cargo.ok ? {} : { hint: "install Rust with rustup (https://rustup.rs); tsoroban build/test compile with cargo" }),
  });

  const rustup = results.rustup;
  const targets = rustup.ok ? rustup.stdout.split(/\r?\n/).map((line) => line.trim()) : [];
  const wasmOk = rustup.ok && targets.includes("wasm32v1-none");
  checks.push({
    name: "wasm32v1-none",
    ok: wasmOk,
    required: true,
    detail: wasmOk ? "target installed" : rustup.ok ? "target missing" : "rustup not found",
    ...(wasmOk ? {} : { hint: "run: rustup target add wasm32v1-none" }),
  });

  const stellar = results.stellar;
  checks.push({
    name: "stellar",
    ok: stellar.ok,
    required: true,
    detail: stellar.ok ? firstLine(stellar) : "not found",
    ...(stellar.ok
      ? {}
      : { hint: "install the Stellar CLI (30.x): https://github.com/stellar/stellar-cli — build, deploy and invoke call it" }),
  });

  const rustfmt = results.rustfmt;
  checks.push({
    name: "rustfmt",
    ok: rustfmt.ok,
    required: false,
    detail: rustfmt.ok ? firstLine(rustfmt) : "not found",
    ...(rustfmt.ok ? {} : { hint: "run: rustup component add rustfmt (only needed for 'tsoroban fmt')" }),
  });

  return { ok: checks.filter((check) => check.required).every((check) => check.ok), checks };
}

export function diagnose(nodeVersion: string, runner: DoctorRunner): DoctorReport {
  return assembleReport(nodeVersion, {
    cargo: runner("cargo", ["--version"]),
    rustup: runner("rustup", ["target", "list", "--installed"]),
    stellar: runner("stellar", ["--version"]),
    rustfmt: runner("rustfmt", ["--version"]),
  });
}

/** Same checks as `diagnose`, but probes the toolchain concurrently. */
export async function diagnoseAsync(
  nodeVersion: string,
  runner: AsyncDoctorRunner,
): Promise<DoctorReport> {
  const [cargo, rustup, stellar, rustfmt] = await Promise.all([
    runner("cargo", ["--version"]),
    runner("rustup", ["target", "list", "--installed"]),
    runner("stellar", ["--version"]),
    runner("rustfmt", ["--version"]),
  ]);
  return assembleReport(nodeVersion, { cargo, rustup, stellar, rustfmt });
}
