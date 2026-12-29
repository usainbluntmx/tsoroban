import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type TemplateName = "basic" | "token" | "sep41";

export const TEMPLATES: TemplateName[] = ["basic", "token", "sep41"];

/** Directory of the installed package (or repo root during development). */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** The complete SEP-41 example, without the language-server reference line. */
function sep41Template(): string {
  const source = readFileSync(resolve(PACKAGE_ROOT, "examples", "sep41", "sep41.ts"), "utf8");
  return source
    .split("\n")
    .filter((line) => !line.startsWith("/// <reference"))
    .join("\n")
    .replace(/^\n+/, "");
}

const RESERVED_CLASS_NAMES = new Set([
  "Error",
  "Result",
  "Map",
  "Vec",
  "Option",
  "InvokeError",
  "String",
  "Symbol",
  "Address",
  "Env",
]);

const NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export interface InitOptions {
  name: string;
  /** Directory that will contain the new project directory (default: cwd). */
  outDir?: string;
  template?: TemplateName;
}

export interface InitResult {
  ok: boolean;
  error?: string;
  directory?: string;
  files?: string[];
  template?: TemplateName;
}

export function pascalCase(name: string): string {
  return name
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function basicTemplate(pascal: string, file: string): string {
  return `// ${pascal}: a tsoroban starter contract.
// check: tsoroban check ${file}   build: tsoroban build ${file}   test: tsoroban test ${file}

@error
export enum Error {
  ZeroAmount = 1,
  NotOwner = 2,
}

@event
export interface Incremented {
  by: Address;
  total: u32;
}

@contract
export class ${pascal} {
  @instance owner: Address;
  @instance count: u32;

  @constructor
  init(owner: Address): void {
    this.owner = owner;
  }

  increment(by: Address, amount: u32): u32 {
    by.requireAuth();
    if (by != this.owner) {
      throw Error.NotOwner;
    }
    if (amount == 0) {
      throw Error.ZeroAmount;
    }
    this.count = this.count + amount;
    emit(Incremented, { by: by, total: this.count });
    return this.count;
  }

  value(): u32 {
    return this.count;
  }

  ownerOf(): Address {
    return this.owner;
  }
}
`;
}

const TOKEN_TEMPLATE = `// A token contract written in the tsoroban subset.

@error
export enum Error {
  InvalidAmount = 1,
  InsufficientBalance = 2,
}

@event
export interface Mint {
  to: Address;
  amount: i128;
}

@event
export interface Transfer {
  from: Address;
  to: Address;
  amount: i128;
}

@contract
export class Token {
  @instance admin: Address;
  @instance decimals: u32;
  @instance name: string;
  @instance symbol: string;
  @persistent balances: Map<Address, i128>;

  @constructor
  init(admin: Address, decimals: u32, name: string, symbol: string): void {
    this.admin = admin;
    this.decimals = decimals;
    this.name = name;
    this.symbol = symbol;
  }

  mint(to: Address, amount: i128): void {
    this.admin.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    this.balances.set(to, (this.balances.get(to) ?? 0n) + amount);
    emit(Mint, { to: to, amount: amount });
  }

  balance(owner: Address): i128 {
    return this.balances.get(owner) ?? 0n;
  }

  transfer(from: Address, to: Address, amount: i128): void {
    from.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    const fromBalance: i128 = this.balances.get(from) ?? 0n;
    if (fromBalance < amount) throw Error.InsufficientBalance;
    this.balances.set(from, fromBalance - amount);
    this.balances.set(to, (this.balances.get(to) ?? 0n) + amount);
    emit(Transfer, { from: from, to: to, amount: amount });
  }
}
`;

/** Constructor arguments and one simulated read per template, so the generated commands run as written. */
const README_COMMANDS: Record<TemplateName, { constructorArgs: string; read: string }> = {
  basic: { constructorArgs: "--owner G...", read: "value" },
  token: {
    constructorArgs: '--admin G... --decimals 7 --name "My Token" --symbol MTK',
    read: "balance --owner G...",
  },
  sep41: {
    constructorArgs: '--admin G... --decimals 7 --name "My Token" --symbol MTK',
    read: "balance --id G...",
  },
};

function readme(name: string, file: string, template: TemplateName): string {
  const { constructorArgs, read } = README_COMMANDS[template];
  return `# ${name}

A Soroban contract written in the tsoroban TypeScript subset (${template} template).

## Commands

\`\`\`bash
tsoroban check ${file}                                # validate the subset rules
tsoroban build ${file}                                # emit Rust, build the wasm under out/
tsoroban test ${file}                                 # generated Rust unit tests via cargo test
\`\`\`

Deploy to testnet, then call it. The constructor arguments go after \`--\`. Replace \`dev\` with your
Stellar CLI identity and \`G...\` with an address (\`stellar keys address dev\` prints yours):

\`\`\`bash
stellar keys generate dev --network testnet --fund    # once, if you have no identity yet
tsoroban deploy ${file} --network testnet --source dev --alias ${name} -- ${constructorArgs}
tsoroban invoke ${name} --network testnet --source dev -- ${read}
\`\`\`

\`invoke\` simulates by default; add \`--send\` before \`--\` to submit a transaction.

Useful while developing:

\`\`\`bash
tsoroban fmt ${file}          # print the generated Rust formatted with rustfmt
tsoroban explain TSB003       # explain a diagnostic and how to fix it
tsoroban doctor               # check the toolchain (node, cargo, wasm32v1-none, stellar, rustfmt)
\`\`\`

The language reference lives at \`docs/language.md\` in the tsoroban repository, and the
\`tsoroban_language\` MCP tool serves the same reference to AI agents.
`;
}

export function initProject(options: InitOptions): InitResult {
  const template: TemplateName = options.template ?? "basic";
  const name = options.name;
  if (!TEMPLATES.includes(template)) {
    return { ok: false, error: `unknown template '${template}' (expected basic, token or sep41)` };
  }
  if (name.length > 40 || !NAME_PATTERN.test(name)) {
    return {
      ok: false,
      error: `project names must be kebab-case (a-z, 0-9 and single dashes), starting with a letter and at most 40 characters`,
    };
  }
  const pascal = pascalCase(name);
  if (template === "basic" && RESERVED_CLASS_NAMES.has(pascal)) {
    return { ok: false, error: `project name '${name}' maps to the reserved type name '${pascal}'` };
  }
  const directory = resolve(options.outDir ?? ".", name);
  if (existsSync(directory) && readdirSync(directory).length > 0) {
    return { ok: false, error: `directory '${directory}' already exists and is not empty` };
  }
  const file = `${name}.ts`;
  const source =
    template === "token" ? TOKEN_TEMPLATE : template === "sep41" ? sep41Template() : basicTemplate(pascal, file);
  mkdirSync(directory, { recursive: true });
  const files = [
    { path: file, content: source },
    { path: "README.md", content: readme(name, file, template) },
    { path: ".gitignore", content: "out/\n" },
  ];
  for (const entry of files) {
    writeFileSync(resolve(directory, entry.path), entry.content, "utf8");
  }
  return {
    ok: true,
    directory,
    files: files.map((entry) => entry.path),
    template,
  };
}
