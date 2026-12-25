import { spawnSync } from "node:child_process";
import { hasErrors, type Diagnostic } from "../diagnostics.js";
import { checkSource } from "./check.js";
import { writeBuildProject } from "./emit-rust.js";

export interface TestRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

export type TestRunner = (args: string[], cwd: string) => TestRunResult;

export interface TestOptions {
  outRoot: string;
  /** Injectable `cargo test` runner for tests. */
  runner?: TestRunner;
}

export interface TestOutcome {
  diagnostics: Diagnostic[];
  ok: boolean;
  passed?: number;
  failed?: number;
  output?: string;
}

const defaultRunner: TestRunner = (args, cwd) => {
  const result = spawnSync("cargo", args, { encoding: "utf8", cwd });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error as NodeJS.ErrnoException } : {}),
  };
};

const SUMMARY = /test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed;/g;

export function parseTestSummary(output: string): { passed: number; failed: number } | undefined {
  let passed = 0;
  let failed = 0;
  let found = false;
  for (const match of output.matchAll(SUMMARY)) {
    found = true;
    passed += Number(match[1]);
    failed += Number(match[2]);
  }
  return found ? { passed, failed } : undefined;
}

/**
 * Writes the cargo project with its generated host tests and runs `cargo test` in it.
 * Requires a Rust toolchain on PATH; the solid testutils dev-dependency is fetched by cargo.
 */
export function testContract(source: string, file: string, options: TestOptions): TestOutcome {
  const check = checkSource(source, file);
  if (hasErrors(check.diagnostics) || !check.ir) {
    return { diagnostics: check.diagnostics, ok: false };
  }

  const project = writeBuildProject(check.ir, options.outRoot, { tests: true });
  const runner = options.runner ?? defaultRunner;
  const result = runner(["test"], project.dir);

  if (result.error) {
    const hint =
      result.error.code === "ENOENT"
        ? "the Rust toolchain ('cargo') was not found on PATH; install it from https://rustup.rs"
        : result.error.message;
    return { diagnostics: check.diagnostics, ok: false, output: hint };
  }

  const output = `${result.stdout}\n${result.stderr}`.trim();
  const summary = parseTestSummary(output);
  return {
    diagnostics: check.diagnostics,
    ok: result.status === 0 && (summary?.failed ?? 0) === 0 && (summary?.passed ?? 0) > 0,
    ...(summary ? { passed: summary.passed, failed: summary.failed } : {}),
    output,
  };
}
