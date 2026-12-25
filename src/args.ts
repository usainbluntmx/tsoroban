export const COMMANDS = [
  "check",
  "build",
  "deploy",
  "test",
  "mcp",
  "init",
  "doctor",
  "explain",
  "fmt",
  "lsp",
] as const;

export type Command = (typeof COMMANDS)[number];

export type Action = Command | "help" | "version";

export interface ParsedArgs {
  action: Action;
  file?: string;
  flags: Record<string, string | boolean>;
  passthrough: string[];
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

const BOOLEAN_FLAGS = new Set([
  "print-rust",
  "help",
  "version",
  "check",
  "json",
  "force",
  "deny-warnings",
  "allow-warnings",
]);
const VALUE_FLAGS = new Set([
  "out",
  "network",
  "source",
  "alias",
  "config-dir",
  "template",
]);
export const NETWORKS: readonly string[] = ["testnet", "mainnet", "futurenet", "localnet"];
const NETWORK_SET = new Set(NETWORKS);

export function isValidNetwork(value: string): boolean {
  return NETWORK_SET.has(value);
}

function isCommand(value: string): value is Command {
  return (COMMANDS as readonly string[]).includes(value);
}

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const passthrough: string[] = [];

  if (argv.length === 0) {
    return { action: "help", flags, passthrough };
  }

  const first = argv[0] as string;
  if (first === "-h" || first === "--help" || first === "help") {
    return { action: "help", flags, passthrough };
  }
  if (first === "-v" || first === "--version" || first === "version") {
    return { action: "version", flags, passthrough };
  }
  if (!isCommand(first)) {
    throw new UsageError(`unknown command '${first}'`);
  }
  if (first === "mcp") {
    if (argv.length > 1) {
      throw new UsageError("'mcp' takes no arguments; configure it as a stdio MCP server");
    }
    return { action: "mcp", flags, passthrough };
  }
  if (first === "lsp") {
    if (argv.length > 1) {
      throw new UsageError("'lsp' takes no arguments; configure it as a stdio language server");
    }
    return { action: "lsp", flags, passthrough };
  }
  if (first === "doctor") {
    if (argv.length > 2 || (argv.length === 2 && argv[1] !== "--json")) {
      throw new UsageError("'doctor' takes no arguments other than --json");
    }
    if (argv.length === 2) flags["json"] = true;
    return { action: "doctor", flags, passthrough };
  }

  const command: Command = first;
  let file: string | undefined;

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i] as string;

    if (token === "--") {
      passthrough.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      const name = eq === -1 ? body : body.slice(0, eq);

      if (BOOLEAN_FLAGS.has(name)) {
        if (eq !== -1) {
          throw new UsageError(`flag '--${name}' does not take a value`);
        }
        flags[name] = true;
        continue;
      }

      if (!VALUE_FLAGS.has(name)) {
        throw new UsageError(`unknown flag '--${name}'`);
      }

      if (eq !== -1) {
        const value = body.slice(eq + 1);
        if (value === "") {
          throw new UsageError(`flag '--${name}' needs a value`);
        }
        flags[name] = value;
        continue;
      }

      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`flag '--${name}' needs a value`);
      }
      flags[name] = value;
      i += 1;
      continue;
    }

    if (token.startsWith("-")) {
      throw new UsageError(`unknown option '${token}'`);
    }

    if (file === undefined) {
      file = token;
      continue;
    }

    throw new UsageError(`unexpected argument '${token}'`);
  }

  if (file === undefined) {
    if (command === "init") throw new UsageError("'init' needs a <name> argument");
    if (command === "explain") throw new UsageError("'explain' needs a diagnostic code (for example TSB003)");
    throw new UsageError(`'${command}' needs a <file.ts> argument`);
  }

  if (passthrough.length > 0 && command !== "deploy") {
    throw new UsageError("arguments after '--' are only accepted by 'deploy'");
  }

  const template = flags["template"];
  if (template !== undefined) {
    if (command !== "init") {
      throw new UsageError("'--template' is only accepted by 'init'");
    }
    if (typeof template === "string" && template !== "basic" && template !== "token") {
      throw new UsageError(`unknown template '${template}' (expected basic or token)`);
    }
  }
  if (flags["check"] === true && command !== "fmt") {
    throw new UsageError("'--check' is only accepted by 'fmt'");
  }
  if (flags["json"] === true) {
    throw new UsageError("'--json' is only accepted by 'doctor'");
  }
  if (flags["force"] === true && command !== "build" && command !== "deploy") {
    throw new UsageError("'--force' is only accepted by 'build' and 'deploy'");
  }
  if (flags["deny-warnings"] === true && command !== "build" && command !== "deploy") {
    throw new UsageError("'--deny-warnings' is only accepted by 'build' and 'deploy'");
  }
  if (flags["allow-warnings"] === true && command !== "deploy") {
    throw new UsageError("'--allow-warnings' is only accepted by 'deploy'");
  }
  if (flags["deny-warnings"] === true && flags["allow-warnings"] === true) {
    throw new UsageError("use either '--deny-warnings' or '--allow-warnings', not both");
  }

  const network = flags["network"];
  if (typeof network === "string" && !isValidNetwork(network)) {
    throw new UsageError(
      `unknown network '${network}' (expected testnet, mainnet, futurenet or localnet)`,
    );
  }

  return { action: command, file, flags, passthrough };
}
