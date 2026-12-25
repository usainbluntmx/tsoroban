#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { parseArgs, UsageError } from "./args.js";
import { buildContract } from "./compiler/build.js";
import { checkSource } from "./compiler/check.js";
import { deployContract } from "./compiler/deploy.js";
import { testContract } from "./compiler/test.js";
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
  test <file.ts> [--out dir]      Generate and run the Rust unit tests with cargo test
  mcp                             Run the MCP server over stdio (tools for AI agents)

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

export function runBuild(file: string, flags: Record<string, string | boolean>): number {
  const source = readSource(file);
  if (source === undefined) return 1;
  const outRoot = typeof flags["out"] === "string" ? flags["out"] : "out";
  const outcome = buildContract(source, file, { outRoot });
  for (const diagnostic of outcome.diagnostics) {
    console.error(formatDiagnostic(diagnostic));
  }
  if (flags["print-rust"] === true && outcome.rust) {
    console.log(outcome.rust);
  }
  if (!outcome.ok) {
    if (outcome.toolOutput) console.error(outcome.toolOutput);
    return 1;
  }
  const wasmPath = outcome.wasmPath ? relative(process.cwd(), outcome.wasmPath) : "";
  console.log(`wasm: ${wasmPath} (${outcome.wasmSize} bytes)`);
  console.log(`hash: ${outcome.wasmHash}`);
  return 0;
}

export function runDeploy(
  file: string,
  flags: Record<string, string | boolean>,
  passthrough: string[],
): number {
  const network = flags["network"];
  if (typeof network !== "string") {
    console.error("tsoroban: 'deploy' needs --network <testnet|mainnet|futurenet|localnet>");
    return 2;
  }
  const source = flags["source"];
  if (typeof source !== "string") {
    console.error("tsoroban: 'deploy' needs --source <identity>");
    return 2;
  }
  const sourceCode = readSource(file);
  if (sourceCode === undefined) return 1;
  const outRoot = typeof flags["out"] === "string" ? flags["out"] : "out";
  const alias = typeof flags["alias"] === "string" ? flags["alias"] : undefined;
  const outcome = deployContract(sourceCode, file, {
    outRoot,
    network,
    source,
    ...(alias ? { alias } : {}),
    ctorArgs: passthrough,
  });
  for (const diagnostic of outcome.diagnostics) {
    console.error(formatDiagnostic(diagnostic));
  }
  if (flags["print-rust"] === true && outcome.rust) {
    console.log(outcome.rust);
  }
  if (!outcome.ok) {
    if (outcome.toolOutput) console.error(outcome.toolOutput);
    return 1;
  }
  const wasmPath = outcome.wasmPath ? relative(process.cwd(), outcome.wasmPath) : "";
  console.log(`wasm: ${wasmPath} (${outcome.wasmSize} bytes)`);
  console.log(`hash: ${outcome.wasmHash}`);
  console.log(`contract: ${outcome.contractId}`);
  return 0;
}

export function runTest(file: string, flags: Record<string, string | boolean>): number {
  const source = readSource(file);
  if (source === undefined) return 1;
  const outRoot = typeof flags["out"] === "string" ? flags["out"] : "out";
  const outcome = testContract(source, file, { outRoot });
  for (const diagnostic of outcome.diagnostics) {
    console.error(formatDiagnostic(diagnostic));
  }
  if (!outcome.ok) {
    if (outcome.output) console.error(outcome.output);
    return 1;
  }
  console.log(`rust tests: ${outcome.passed} passed, ${outcome.failed ?? 0} failed`);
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
    case "build":
      return runBuild(parsed.file as string, parsed.flags);
    case "deploy":
      return runDeploy(parsed.file as string, parsed.flags, parsed.passthrough);
    case "test":
      return runTest(parsed.file as string, parsed.flags);
    case "mcp": {
      void import("./mcp/server.js")
        .then((module) => module.startStdioServer())
        .catch((error: unknown) => {
          console.error(
            `tsoroban: mcp server failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          process.exitCode = 1;
        });
      return 0;
    }
    default:
      console.error(
        `tsoroban: the '${parsed.action}' command is not implemented yet (day 2-4 of the build schedule)`,
      );
      return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
