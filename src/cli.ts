#!/usr/bin/env node
import { parseArgs, UsageError } from "./args.js";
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
    default:
      console.error(
        `tsoroban: the '${parsed.action}' command is not implemented yet (day 1-4 of the build schedule)`,
      );
      return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
