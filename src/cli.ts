#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs, UsageError } from "./args.js";
import { checkSource } from "./compiler/check.js";
import { formatDiagnostic, hasErrors } from "./diagnostics.js";
import { VERSION } from "./version.js";

export const HELP = `tsoroban ${VERSION} — write Soroban contracts in TypeScript, deploy auditable Rust.

Usage:
  tsoroban <command> <file.ts> [options] [-- args]

Commands:
  check <file.ts>                 Validate a contract file and report diagnostics
  build <file.ts> [--out dir]     Compile TypeScript to Rust and build the wasm
  deploy <file.ts> [options]      Compile, build and deploy to a Stellar network
                                  --network <testnet|mainnet|futurenet|localnet>
                                  --source <identity>
                                  --alias <name>

Options:
  --print-rust                    Print the generated Rust before building
  -h, --help                      Show this help
  -v, --version                   Print the version

Anything after \`--\` is passed to the contract constructor when deploying.
`;

function readSource(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`tsoroban: cannot read '${file}': ${message}`);
    return undefined;
  }
}

export function runCheck(file: string): number {
  const source = readSource(file);
  if (source === undefined) return 1;
  const outcome = checkSource(source, file);
  for (const diagnostic of outcome.diagnostics) {
    console.error(formatDiagnostic(diagnostic));
  }
  if (hasErrors(outcome.diagnostics)) return 1;
  console.log("ok");
  return 0;
}

export function main(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`tsoroban: ${error.message}`);
      return 2;
    }
    throw error;
  }

  switch (parsed.action) {
    case "help":
      console.log(HELP);
      return 0;
    case "version":
      console.log(VERSION);
      return 0;
    case "check":
      return runCheck(parsed.file as string);
    default:
      console.error(
        `tsoroban: the '${parsed.action}' command is not implemented yet (day 2-4 of the build schedule)`,
      );
      return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
