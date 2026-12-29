#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { isValidNetwork, NETWORKS, parseArgs, parseInvokeCall, UsageError } from "./args.js";
import { explainDiagnostic, listDiagnosticCodes } from "./compiler/explain.js";
import { initProject, type TemplateName } from "./compiler/init.js";
import { formatDiagnostic, hasErrors } from "./diagnostics.js";
import { defaultDoctorRunnerAsync, diagnoseAsync } from "./doctor.js";
import { VERSION } from "./version.js";

export const HELP = `tsoroban ${VERSION} — write Soroban contracts in TypeScript, deploy auditable Rust.

Usage:
  tsoroban <command> [options]

Commands:
  check <file.ts>                 Validate a contract file and report diagnostics
  build <file.ts> [--out dir]     Compile TypeScript to Rust and build the wasm
                                  --force rebuilds even when the Rust is unchanged
                                  --deny-warnings fails on TSB100/TSB103 and other warnings
  deploy <file.ts> [options]      Compile, build and deploy to a Stellar network
                                  --network <testnet|mainnet|futurenet|localnet>
                                  --source <identity>
                                  --alias <name>
                                  --deny-warnings fails on any warning
                                  --allow-warnings skips the mainnet TSB100/TSB103 gate
  test <file.ts> [--out dir]      Generate and run the Rust unit tests with cargo test
  invoke <id|alias> [options] -- <fn> [--arg value ...]
                                  Call a deployed contract with the Stellar CLI
                                  --network <testnet|mainnet|futurenet|localnet>
                                  --source <identity>
                                  --send submits the transaction (default: simulate only)
  fmt <file.ts> [--check]         Print the generated Rust formatted with rustfmt
                                  --check exits 1 when the emitted Rust is not clean
  init <name> [--out dir] [--template basic|token|sep41]
                                  Scaffold a contract project (default template: basic)
  doctor [--json]                 Check the toolchain: node, cargo, wasm32v1-none, stellar, rustfmt
  explain <code>                  Explain a TSB### diagnostic and how to fix it
  mcp                             Run the MCP server over stdio (tools for AI agents)
  lsp                             Run the LSP server over stdio (editor diagnostics)

Options:
  --print-rust                    Print the generated Rust before building
  -h, --help                      Show this help
  -v, --version                   Print the version

Anything after \`--\` is passed to the contract constructor when deploying, or is the function name
and its --name value arguments when invoking.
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

export async function runCheck(file: string): Promise<number> {
  const source = readSource(file);
  if (source === undefined) return 1;
  const { checkSource } = await import("./compiler/check.js");
  const outcome = checkSource(source, file);
  for (const diagnostic of outcome.diagnostics) {
    console.error(formatDiagnostic(diagnostic));
  }
  if (hasErrors(outcome.diagnostics)) return 1;
  console.log("ok");
  return 0;
}

export async function runBuild(
  file: string,
  flags: Record<string, string | boolean>,
): Promise<number> {
  const source = readSource(file);
  if (source === undefined) return 1;
  const { buildContract } = await import("./compiler/build.js");
  const outRoot = typeof flags["out"] === "string" ? flags["out"] : "out";
  const outcome = buildContract(source, file, {
    outRoot,
    ...(flags["force"] === true ? { force: true } : {}),
    ...(flags["deny-warnings"] === true ? { denyWarnings: true } : {}),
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
  return 0;
}

export async function runDeploy(
  file: string,
  flags: Record<string, string | boolean>,
  passthrough: string[],
): Promise<number> {
  const network = flags["network"];
  if (typeof network !== "string") {
    console.error("tsoroban: 'deploy' needs --network <testnet|mainnet|futurenet|localnet>");
    return 2;
  }
  if (!isValidNetwork(network)) {
    console.error(
      `tsoroban: unknown network '${network}' (expected ${NETWORKS.join(", ")})`,
    );
    return 2;
  }
  const source = flags["source"];
  if (typeof source !== "string") {
    console.error("tsoroban: 'deploy' needs --source <identity>");
    return 2;
  }
  const sourceCode = readSource(file);
  if (sourceCode === undefined) return 1;
  const { deployContract } = await import("./compiler/deploy.js");
  const outRoot = typeof flags["out"] === "string" ? flags["out"] : "out";
  const alias = typeof flags["alias"] === "string" ? flags["alias"] : undefined;
  const allowWarnings = flags["allow-warnings"] === true;
  const denyWarnings = flags["deny-warnings"] === true;
  const denyAuthWarnings = network === "mainnet" && !allowWarnings;
  const outcome = deployContract(sourceCode, file, {
    outRoot,
    network,
    source,
    ...(alias ? { alias } : {}),
    ...(flags["force"] === true ? { force: true } : {}),
    ...(denyWarnings ? { denyWarnings: true } : {}),
    ...(denyAuthWarnings ? { denyAuthWarnings: true } : {}),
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
  if (outcome.transactionHash) console.log(`tx: ${outcome.transactionHash}`);
  return 0;
}

export async function runInvoke(
  contract: string,
  flags: Record<string, string | boolean>,
  passthrough: string[],
): Promise<number> {
  const network = flags["network"];
  if (typeof network !== "string") {
    console.error("tsoroban: 'invoke' needs --network <testnet|mainnet|futurenet|localnet>");
    return 2;
  }
  if (!isValidNetwork(network)) {
    console.error(`tsoroban: unknown network '${network}' (expected ${NETWORKS.join(", ")})`);
    return 2;
  }
  const source = flags["source"];
  if (typeof source !== "string") {
    console.error("tsoroban: 'invoke' needs --source <identity>");
    return 2;
  }
  const call = parseInvokeCall(passthrough);
  if (typeof call === "string") {
    console.error(`tsoroban: ${call}`);
    return 2;
  }
  const { runInvokeTool } = await import("./mcp/tools.js");
  let outcome;
  try {
    outcome = runInvokeTool({
      contractId: contract,
      fn: call.fn,
      args: call.args,
      network,
      identity: source,
      send: flags["send"] === true,
    });
  } catch (error) {
    console.error(`tsoroban: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  if (outcome.stdout) console.log(outcome.stdout);
  if (outcome.stderr) console.error(outcome.stderr);
  if (!outcome.ok) {
    if (outcome.error) console.error(`tsoroban: ${outcome.error}`);
    return 1;
  }
  const { parseTransactionHash } = await import("./compiler/deploy.js");
  const transactionHash = parseTransactionHash(`${outcome.stdout}\n${outcome.stderr}`);
  if (transactionHash) console.log(`tx: ${transactionHash}`);
  return 0;
}

export async function runTest(
  file: string,
  flags: Record<string, string | boolean>,
): Promise<number> {
  const source = readSource(file);
  if (source === undefined) return 1;
  const { testContract } = await import("./compiler/test.js");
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

export function runInit(name: string, flags: Record<string, string | boolean>): number {
  const template = typeof flags["template"] === "string" ? (flags["template"] as TemplateName) : undefined;
  const outDir = typeof flags["out"] === "string" ? flags["out"] : undefined;
  const result = initProject({
    name,
    ...(outDir ? { outDir } : {}),
    ...(template ? { template } : {}),
  });
  if (!result.ok) {
    console.error(`tsoroban: ${result.error}`);
    return 1;
  }
  const directory = result.directory as string;
  const rel = relative(process.cwd(), directory);
  const shown = rel === "" ? "." : rel.startsWith("..") ? directory : rel;
  console.log(`created ${shown}/ (${result.template} template)`);
  for (const file of result.files ?? []) {
    console.log(`  ${file}`);
  }
  console.log("next:");
  console.log(`  tsoroban check ${shown}/${name}.ts`);
  console.log(`  tsoroban build ${shown}/${name}.ts`);
  console.log(`  tsoroban test ${shown}/${name}.ts`);
  return 0;
}

export async function runDoctor(flags: Record<string, string | boolean>): Promise<number> {
  const report = await diagnoseAsync(process.versions.node, defaultDoctorRunnerAsync);
  if (flags["json"] === true) {
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }
  for (const check of report.checks) {
    const mark = check.ok ? "ok" : check.required ? "!!" : "--";
    console.log(`${mark} ${check.name}: ${check.detail}`);
    if (!check.ok && check.hint) console.log(`   hint: ${check.hint}`);
  }
  const failedRequired = report.checks.filter((check) => check.required && !check.ok).length;
  const missingOptional = report.checks.filter((check) => !check.required && !check.ok).length;
  const okCount = report.checks.filter((check) => check.ok).length;
  console.log(
    `tsoroban doctor: ${okCount} ok, ${failedRequired} missing required, ${missingOptional} optional missing`,
  );
  return report.ok ? 0 : 1;
}

export function runExplain(code: string): number {
  const entry = explainDiagnostic(code);
  if (!entry) {
    console.error(`tsoroban: unknown diagnostic code '${code}'`);
    console.error(`known codes: ${listDiagnosticCodes().join(", ")}`);
    return 2;
  }
  console.log(`${entry.code} — ${entry.title}`);
  console.log("");
  console.log(entry.meaning);
  console.log("");
  console.log("hints:");
  for (const hint of entry.hints) console.log(`  - ${hint}`);
  return 0;
}

export async function runFmt(
  file: string,
  flags: Record<string, string | boolean>,
): Promise<number> {
  const source = readSource(file);
  if (source === undefined) return 1;
  const { formatContract } = await import("./compiler/fmt.js");
  const check = flags["check"] === true;
  const outcome = formatContract(source, file, { check });
  for (const diagnostic of outcome.diagnostics) {
    console.error(formatDiagnostic(diagnostic));
  }
  if (!outcome.ok) {
    if (outcome.toolOutput) {
      console.error(`tsoroban: ${outcome.toolOutput}`);
    } else if (check && outcome.changed === true) {
      console.error(
        `tsoroban: ${resolve(file)} is not rustfmt-clean (run 'tsoroban fmt ${file}' to print the formatted Rust)`,
      );
    }
    return 1;
  }
  if (check) {
    console.log("ok");
    return 0;
  }
  process.stdout.write(outcome.formatted as string);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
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
    case "invoke":
      return runInvoke(parsed.file as string, parsed.flags, parsed.passthrough);
    case "test":
      return runTest(parsed.file as string, parsed.flags);
    case "init":
      return runInit(parsed.file as string, parsed.flags);
    case "doctor":
      return runDoctor(parsed.flags);
    case "explain":
      return runExplain(parsed.file as string);
    case "fmt":
      return runFmt(parsed.file as string, parsed.flags);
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
    case "lsp": {
      void import("./lsp/server.js")
        .then((module) => module.startLspServer())
        .catch((error: unknown) => {
          console.error(
            `tsoroban: lsp server failed: ${error instanceof Error ? error.message : String(error)}`,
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

void main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(`tsoroban: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
