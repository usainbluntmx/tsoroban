import { spawnSync } from "node:child_process";
import { hasErrors, type Diagnostic } from "../diagnostics.js";
import { checkSource } from "./check.js";
import { emitRust } from "./emit-rust.js";

export interface FmtRunnerResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

export type FmtRunner = (rust: string) => FmtRunnerResult;

export interface FmtOptions {
  /** Only report whether the emitted Rust is already rustfmt-clean. */
  check?: boolean;
  /** Injectable rustfmt runner for tests. */
  runner?: FmtRunner;
}

export interface FmtOutcome {
  diagnostics: Diagnostic[];
  ok: boolean;
  formatted?: string;
  changed?: boolean;
  toolOutput?: string;
}

export function defaultFmtRunner(rust: string): FmtRunnerResult {
  const result = spawnSync("rustfmt", ["--edition", "2021", "--emit", "stdout"], {
    input: rust,
    encoding: "utf8",
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error as NodeJS.ErrnoException } : {}),
  };
}

function normalize(rust: string): string {
  return rust
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .trim();
}

export function formatContract(source: string, file: string, options: FmtOptions = {}): FmtOutcome {
  const check = checkSource(source, file);
  if (hasErrors(check.diagnostics) || !check.ir) {
    return { diagnostics: check.diagnostics, ok: false };
  }
  const { rust } = emitRust(check.ir);
  const runner = options.runner ?? defaultFmtRunner;
  const result = runner(rust);
  if (!result.ok) {
    const hint =
      result.error?.code === "ENOENT"
        ? "rustfmt was not found on PATH; install it with: rustup component add rustfmt"
        : (result.stderr || result.error?.message || "rustfmt failed").trim();
    return { diagnostics: check.diagnostics, ok: false, toolOutput: hint };
  }
  const formatted = `${result.stdout.trimEnd()}\n`;
  const changed = normalize(formatted) !== normalize(rust);
  if (options.check === true) {
    return { diagnostics: check.diagnostics, ok: !changed, formatted, changed };
  }
  return { diagnostics: check.diagnostics, ok: true, formatted, changed };
}
