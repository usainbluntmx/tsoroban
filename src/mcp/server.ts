import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { VERSION } from "../version.js";
import {
  exampleSource,
  languageReference,
  listExamples,
  runBuildTool,
  runCheckTool,
  runDeployTool,
  runExplainTool,
  runInvokeTool,
  runTestTool,
} from "./tools.js";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function text(value: unknown, isError = false): {
  content: { type: "text"; text: string }[];
  isError?: boolean;
} {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

const SOURCE_SCHEMA = {
  code: z.string().optional().describe("TypeScript contract text. Takes precedence over 'file'."),
  file: z.string().optional().describe("Path to a .ts contract on the machine running this server."),
};

export function createServer(): McpServer {
  const server = new McpServer({ name: "tsoroban", version: VERSION });

  server.registerTool(
    "tsoroban_language",
    {
      title: "tsoroban language reference",
      description:
        "Read the accepted TypeScript subset for Soroban contracts: types, state decorators, statements, builtins, the emitted Rust and every TSB### diagnostic. Call this before writing a contract.",
    },
    async () => text(languageReference()),
  );

  server.registerTool(
    "tsoroban_examples",
    {
      title: "tsoroban examples",
      description:
        "List the example contracts shipped with tsoroban (counter, token, escrow, registry, order, vault, notes, board, staking, sep41) or return one example's TypeScript source by name.",
      inputSchema: {
        name: z
          .string()
          .optional()
          .describe("Example name (counter, token, escrow, registry, order, vault, notes, board, staking, sep41). Omit to list the available ones."),
      },
    },
    async ({ name }) => {
      try {
        if (!name) {
          return text(listExamples());
        }
        return text(exampleSource(name));
      } catch (error) {
        return text({ ok: false, error: message(error) }, true);
      }
    },
  );

  server.registerTool(
    "tsoroban_explain",
    {
      title: "tsoroban explain",
      description:
        "Explain a TSB### diagnostic code: what it means and how to fix it. Call it whenever tsoroban_check reports a code you are unsure about. Accepts codes such as TSB003 (case-insensitive).",
      inputSchema: {
        code: z.string().describe("Diagnostic code such as TSB003 or TSB100."),
      },
    },
    async ({ code }) => {
      const result = runExplainTool(code);
      return text(result, !result.ok);
    },
  );

  server.registerTool(
    "tsoroban_check",
    {
      title: "tsoroban check",
      description:
        "Validate a TypeScript contract without building. Returns { ok, diagnostics } where each diagnostic is 'file:line:col TSB### message'. Use it until ok is true, then build.",
      inputSchema: SOURCE_SCHEMA,
    },
    async (input) => {
      try {
        const result = runCheckTool(input);
        return text(result, !result.ok);
      } catch (error) {
        return text({ ok: false, error: message(error) }, true);
      }
    },
  );

  server.registerTool(
    "tsoroban_build",
    {
      title: "tsoroban build",
      description:
        "Compile a TypeScript contract to Rust, write the cargo project under 'out' and run `stellar contract build` to produce the wasm. Requires the Stellar CLI 30.x and a Rust toolchain with wasm32v1-none on PATH. Returns the wasm path, size and sha256 (and the generated Rust when includeRust is true). Set compile=false to only emit the Rust project.",
      inputSchema: {
        ...SOURCE_SCHEMA,
        out: z.string().optional().describe("Output directory for the cargo project (default 'out')."),
        includeRust: z.boolean().optional().describe("Include the generated Rust source in the result."),
        allowWarnings: z
          .boolean()
          .optional()
          .describe("Build even when validation reports warnings (TSB100). Default: refuse."),
        compile: z
          .boolean()
          .optional()
          .describe("Set to false to skip `stellar contract build` and only write the Rust project."),
      },
    },
    async (input) => {
      try {
        const result = runBuildTool(input);
        return text(result, !result.ok);
      } catch (error) {
        return text({ ok: false, error: message(error) }, true);
      }
    },
  );

  server.registerTool(
    "tsoroban_test",
    {
      title: "tsoroban test",
      description:
        "Write the cargo project with its generated #[cfg(test)] Rust tests (constructor storage assertions plus one smoke invocation per exported function) and run `cargo test` on the host, no network needed. Requires cargo on PATH. Returns { ok, passed, failed, output }.",
      inputSchema: {
        ...SOURCE_SCHEMA,
        out: z.string().optional().describe("Output directory for the cargo project (default 'out')."),
      },
    },
    async (input) => {
      try {
        const result = runTestTool(input);
        return text(result, !result.ok);
      } catch (error) {
        return text({ ok: false, error: message(error) }, true);
      }
    },
  );

  server.registerTool(
    "tsoroban_deploy",
    {
      title: "tsoroban deploy",
      description:
        "Compile, build and deploy a TypeScript contract with `stellar contract deploy`. 'identity' is a Stellar CLI identity (alias in the local keystore) that signs; secrets never travel through this tool. Constructor arguments go in 'ctorArgs' as CLI pairs, e.g. ['--admin', 'G...', '--decimals', '7']. Returns the contract id. Testnet first: mainnet spends real funds, so confirm with the user before deploying there.",
      inputSchema: {
        ...SOURCE_SCHEMA,
        network: z.enum(["testnet", "mainnet", "futurenet", "localnet"]).describe("Target network."),
        identity: z
          .string()
          .describe("Stellar CLI identity (alias) that signs the deploy, e.g. 'dev'."),
        alias: z.string().optional().describe("Optional alias to save in the local Stellar CLI keystore."),
        ctorArgs: z
          .array(z.string())
          .optional()
          .describe("Constructor arguments as CLI flags and values: ['--admin', 'G...', '--decimals', '7']."),
        out: z.string().optional().describe("Output directory for the cargo project (default 'out')."),
        includeRust: z.boolean().optional().describe("Include the generated Rust source in the result."),
        allowWarnings: z
          .boolean()
          .optional()
          .describe("Deploy even when validation reports warnings (TSB100). Default: refuse."),
      },
    },
    async (input) => {
      try {
        const result = runDeployTool(input);
        return text(result, !result.ok);
      } catch (error) {
        return text({ ok: false, error: message(error) }, true);
      }
    },
  );

  server.registerTool(
    "tsoroban_invoke",
    {
      title: "tsoroban invoke",
      description:
        "Call a function on a deployed contract with `stellar contract invoke`. Without 'send' (default) the call is only simulated (a read). Set send=true to submit a transaction signed by 'identity'. 'args' is a plain object of function arguments.",
      inputSchema: {
        contractId: z.string().describe("Contract id (C...) or a local Stellar CLI alias."),
        fn: z.string().describe("Contract function name."),
        args: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe("Function arguments, e.g. { owner: 'G...' }."),
        network: z.enum(["testnet", "mainnet", "futurenet", "localnet"]).describe("Target network."),
        identity: z
          .string()
          .describe("Stellar CLI identity used as the simulation source; it signs when send is true."),
        send: z.boolean().optional().describe("Submit the transaction (default false: simulate only)."),
      },
    },
    async (input) => {
      try {
        const result = runInvokeTool(input);
        return text(result, !result.ok);
      } catch (error) {
        return text({ ok: false, error: message(error) }, true);
      }
    },
  );

  return server;
}

/** Runs the tsoroban MCP server over stdio (stdout is reserved for the protocol). */
export async function startStdioServer(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
