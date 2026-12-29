import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { parseArgs, UsageError } from "../src/args.js";
import { checkSource } from "../src/compiler/check.js";
import { explainDiagnostic, listDiagnosticCodes } from "../src/compiler/explain.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { formatContract } from "../src/compiler/fmt.js";
import { initProject, pascalCase } from "../src/compiler/init.js";
import { diagnose, diagnoseAsync, type AsyncDoctorRunner, type DoctorRunner } from "../src/doctor.js";
import { runExplainTool } from "../src/mcp/tools.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const counterExample = fileURLToPath(new URL("../../examples/counter/counter.ts", import.meta.url));

function usageError(argv: string[]): string {
  try {
    parseArgs(argv);
  } catch (error) {
    assert.ok(error instanceof UsageError, `expected UsageError, got ${String(error)}`);
    return error.message;
  }
  assert.fail(`expected UsageError for ${JSON.stringify(argv)}`);
}

function runCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", ...(cwd ? { cwd } : {}) });
}

function hasRustfmt(): boolean {
  const result = spawnSync("rustfmt", ["--version"], { encoding: "utf8" });
  return !result.error && result.status === 0;
}

describe("parseArgs: ergonomics commands", () => {
  it("parses init, doctor, explain and fmt", () => {
    const init = parseArgs(["init", "my-notes", "--out", "apps", "--template", "token"]);
    assert.equal(init.action, "init");
    assert.equal(init.file, "my-notes");
    assert.deepEqual(init.flags, { out: "apps", template: "token" });

    const doctor = parseArgs(["doctor"]);
    assert.equal(doctor.action, "doctor");
    assert.equal(doctor.file, undefined);
    assert.deepEqual(doctor.flags, {});

    const doctorJson = parseArgs(["doctor", "--json"]);
    assert.deepEqual(doctorJson.flags, { json: true });

    const explain = parseArgs(["explain", "TSB003"]);
    assert.equal(explain.action, "explain");
    assert.equal(explain.file, "TSB003");

    const fmt = parseArgs(["fmt", "a.ts", "--check"]);
    assert.equal(fmt.action, "fmt");
    assert.equal(fmt.file, "a.ts");
    assert.deepEqual(fmt.flags, { check: true });
  });

  it("rejects missing positionals and misplaced flags", () => {
    assert.match(usageError(["init"]), /'init' needs a <name> argument/);
    assert.match(usageError(["explain"]), /'explain' needs a diagnostic code/);
    assert.match(usageError(["doctor", "extra"]), /'doctor' takes no arguments/);
    assert.match(usageError(["doctor", "--json", "x"]), /'doctor' takes no arguments/);
    assert.match(usageError(["init", "x", "--template", "fancy"]), /unknown template 'fancy'/);
    assert.match(usageError(["check", "a.ts", "--template", "basic"]), /'--template' is only accepted by 'init'/);
    assert.match(usageError(["check", "a.ts", "--check"]), /'--check' is only accepted by 'fmt'/);
    assert.match(usageError(["check", "a.ts", "--json"]), /'--json' is only accepted by 'doctor'/);

    const forcedBuild = parseArgs(["build", "a.ts", "--force"]);
    assert.equal(forcedBuild.flags["force"], true);
    const forcedDeploy = parseArgs(["deploy", "a.ts", "--network", "testnet", "--source", "dev", "--force"]);
    assert.equal(forcedDeploy.flags["force"], true);
    assert.match(usageError(["check", "a.ts", "--force"]), /'--force' is only accepted by 'build' and 'deploy'/);
    assert.match(usageError(["test", "a.ts", "--force"]), /'--force' is only accepted by 'build' and 'deploy'/);
  });
});

describe("explain", () => {
  it("documents every diagnostic code with a title, meaning and hints", () => {
    const codes = listDiagnosticCodes();
    assert.equal(codes.length, 32);
    assert.deepEqual(codes.slice(0, 3), ["TSB001", "TSB002", "TSB003"]);
    assert.ok(codes.includes("TSB023"));
    assert.ok(codes.includes("TSB024"));
    assert.ok(codes.includes("TSB025"));
    assert.ok(codes.includes("TSB026"));
    assert.ok(codes.includes("TSB027"));
    assert.ok(codes.includes("TSB028"));
    assert.ok(codes.includes("TSB100"));
    assert.ok(codes.includes("TSB101"));
    assert.ok(codes.includes("TSB102"));
    assert.ok(codes.includes("TSB103"));
    for (const code of codes) {
      const entry = explainDiagnostic(code);
      assert.ok(entry, code);
      assert.equal(entry.code, code);
      assert.ok(entry.title.length > 3, code);
      assert.ok(entry.meaning.length > 20, code);
      assert.ok(entry.hints.length >= 1, code);
    }
  });

  it("is case-insensitive and returns undefined for unknown codes", () => {
    assert.equal(explainDiagnostic("tsb003")?.code, "TSB003");
    assert.equal(explainDiagnostic(" TSB100 ")?.code, "TSB100");
    assert.equal(explainDiagnostic("TSB999"), undefined);
    assert.equal(explainDiagnostic("nope"), undefined);
  });

  it("serves the MCP explain tool result", () => {
    const ok = runExplainTool("TSB020");
    assert.equal(ok.ok, true);
    assert.equal(ok.ok && ok.code, "TSB020");
    const bad = runExplainTool("TSB999");
    assert.equal(bad.ok, false);
    assert.equal(!bad.ok && bad.error, "unknown diagnostic code 'TSB999'");
    assert.ok(!bad.ok && bad.knownCodes.includes("TSB003"));
  });
});

describe("init", () => {
  it("scaffolds a basic project whose source passes check", () => {
    const root = mkdtempSync(join(tmpdir(), "tsoroban-init-"));
    const result = initProject({ name: "my-notes", outDir: root });
    assert.equal(result.ok, true);
    assert.deepEqual(result.files, ["my-notes.ts", "README.md", ".gitignore"]);
    const dir = join(root, "my-notes");
    assert.deepEqual(readdirSync(dir).sort(), [".gitignore", "README.md", "my-notes.ts"]);
    const source = readFileSync(join(dir, "my-notes.ts"), "utf8");
    assert.match(source, /export class MyNotes \{/);
    assert.deepEqual(checkSource(source, "my-notes.ts").diagnostics, []);
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    assert.match(readme, /tsoroban check my-notes\.ts/);
    assert.match(readme, /tsoroban explain TSB003/);
    assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "out/\n");
    // the deploy command of every template passes exactly its constructor arguments
    for (const template of ["basic", "token", "sep41"] as const) {
      const name = `${template}-app`;
      assert.equal(initProject({ name, outDir: root, template }).ok, true);
      const code = readFileSync(join(root, name, `${name}.ts`), "utf8");
      const text = readFileSync(join(root, name, "README.md"), "utf8");
      const params = /@constructor\s+init\(([^)]*)\)/.exec(code);
      const deploy = /^tsoroban deploy .* --alias (\S+) -- (.*)$/m.exec(text);
      assert.ok(params && deploy, template);
      const expected = params[1]!.split(",").map((param) => param.split(":")[0]!.trim());
      const flags = [...deploy[2]!.matchAll(/--([a-z]+)/g)].map((match) => match[1]);
      assert.deepEqual(flags, expected, template);
      assert.equal(deploy[1], name);
    }
  });

  it("scaffolds the token template and passes check", () => {
    const root = mkdtempSync(join(tmpdir(), "tsoroban-init-token-"));
    const result = initProject({ name: "gold", outDir: root, template: "token" });
    assert.equal(result.ok, true);
    assert.equal(result.template, "token");
    const source = readFileSync(join(root, "gold", "gold.ts"), "utf8");
    assert.match(source, /export class Token \{/);
    assert.deepEqual(checkSource(source, "gold.ts").diagnostics, []);
  });

  it("scaffolds the sep41 template and passes check", () => {
    const root = mkdtempSync(join(tmpdir(), "tsoroban-init-sep41-"));
    const result = initProject({ name: "usd-token", outDir: root, template: "sep41" });
    assert.equal(result.ok, true);
    assert.equal(result.template, "sep41");
    const source = readFileSync(join(root, "usd-token", "usd-token.ts"), "utf8");
    assert.match(source, /export class Sep41 \{/);
    assert.match(source, /allowance\(from: Address, spender: Address\)/);
    assert.doesNotMatch(source, /<reference/);
    assert.deepEqual(checkSource(source, "usd-token.ts").diagnostics, []);
    const parsed = parseArgs(["init", "usd-token", "--template", "sep41"]);
    assert.deepEqual(parsed.flags, { template: "sep41" });
  });

  it("rejects bad names, reserved class names, unknown templates and non-empty directories", () => {
    const root = mkdtempSync(join(tmpdir(), "tsoroban-init-bad-"));
    assert.match(initProject({ name: "MyApp", outDir: root }).error ?? "", /kebab-case/);
    assert.match(initProject({ name: "my_app", outDir: root }).error ?? "", /kebab-case/);
    assert.match(initProject({ name: "-bad", outDir: root }).error ?? "", /kebab-case/);
    assert.match(initProject({ name: "a--b", outDir: root }).error ?? "", /kebab-case/);
    assert.match(initProject({ name: "a".repeat(41), outDir: root }).error ?? "", /kebab-case/);
    assert.match(initProject({ name: "error", outDir: root }).error ?? "", /reserved type name 'Error'/);
    assert.match(
      initProject({ name: "ok-name", outDir: root, template: "nope" as never }).error ?? "",
      /unknown template 'nope'/,
    );
    mkdirSync(join(root, "taken"));
    writeFileSync(join(root, "taken", "x.txt"), "x");
    assert.match(initProject({ name: "taken", outDir: root }).error ?? "", /already exists/);
    mkdirSync(join(root, "empty"));
    assert.equal(initProject({ name: "empty", outDir: root }).ok, true);
    assert.equal(pascalCase("my-long-name"), "MyLongName");
    assert.equal(existsSync(join(root, "empty", "empty.ts")), true);
  });
});

describe("doctor", () => {
  const healthy: DoctorRunner = (command) => {
    if (command === "cargo") return { ok: true, stdout: "cargo 1.101.0 (abc)\n", stderr: "" };
    if (command === "rustup") return { ok: true, stdout: "rustc 1.101.0\nwasm32v1-none\n", stderr: "" };
    if (command === "stellar") return { ok: true, stdout: "stellar 30.1.0 (abc)\n", stderr: "" };
    if (command === "rustfmt") return { ok: true, stdout: "rustfmt 1.12.0-stable\n", stderr: "" };
    return { ok: false, stdout: "", stderr: "", error: { code: "ENOENT" } as NodeJS.ErrnoException };
  };

  it("reports every check when the toolchain is complete", () => {
    const report = diagnose("24.21.0", healthy);
    assert.equal(report.ok, true);
    assert.deepEqual(
      report.checks.map((check) => check.name),
      ["node", "cargo", "wasm32v1-none", "stellar", "rustfmt"],
    );
    assert.equal(report.checks[1]?.detail, "cargo 1.101.0 (abc)");
    assert.equal(report.checks[4]?.detail, "rustfmt 1.12.0-stable");
  });

  it("fails required checks with hints and tolerates a missing rustfmt", () => {
    const noCargo = diagnose("24.21.0", (command) => {
      if (command === "cargo") return { ok: false, stdout: "", stderr: "", error: { code: "ENOENT" } as NodeJS.ErrnoException };
      return healthy(command, []);
    });
    assert.equal(noCargo.ok, false);
    const cargo = noCargo.checks.find((check) => check.name === "cargo");
    assert.equal(cargo?.detail, "not found");
    assert.match(cargo?.hint ?? "", /rustup/);

    const noTarget = diagnose("24.21.0", (command) =>
      command === "rustup" ? { ok: true, stdout: "rustc 1.101.0\n", stderr: "" } : healthy(command, []),
    );
    assert.equal(noTarget.ok, false);
    const target = noTarget.checks.find((check) => check.name === "wasm32v1-none");
    assert.equal(target?.detail, "target missing");
    assert.match(target?.hint ?? "", /rustup target add wasm32v1-none/);

    const noStellar = diagnose("24.21.0", (command) =>
      command === "stellar" ? { ok: false, stdout: "", stderr: "", error: { code: "ENOENT" } as NodeJS.ErrnoException } : healthy(command, []),
    );
    assert.equal(noStellar.ok, false);
    assert.match(noStellar.checks.find((check) => check.name === "stellar")?.hint ?? "", /stellar-cli/);

    const noRustfmt = diagnose("24.21.0", (command) =>
      command === "rustfmt" ? { ok: false, stdout: "", stderr: "", error: { code: "ENOENT" } as NodeJS.ErrnoException } : healthy(command, []),
    );
    assert.equal(noRustfmt.ok, true);
    const rustfmt = noRustfmt.checks.find((check) => check.name === "rustfmt");
    assert.equal(rustfmt?.ok, false);
    assert.equal(rustfmt?.required, false);
  });

  it("checks the Node version against 22.12.0", () => {
    assert.equal(diagnose("22.12.0", healthy).ok, true);
    assert.equal(diagnose("23.0.0", healthy).ok, true);
    assert.equal(diagnose("22.11.9", healthy).ok, false);
    assert.equal(diagnose("20.9.0", healthy).ok, false);
    assert.equal(diagnose("unknown", healthy).ok, false);
    const node = diagnose("20.9.0", healthy).checks[0];
    assert.match(node?.hint ?? "", /Node\.js 22\.12/);
  });
});

describe("fmt", () => {
  const source = `@contract\nexport class C {\n  @instance x: u32;\n  get(): u32 { return this.x; }\n}\n`;

  it("returns rustfmt output and flags whether it differs from the emitted Rust", () => {
    const entry = checkSource(source, "c.ts");
    assert.ok(entry.ir);
    const rust = emitRust(entry.ir).rust;
    const same = formatContract(source, "c.ts", { runner: () => ({ ok: true, stdout: rust, stderr: "" }) });
    assert.equal(same.ok, true);
    assert.equal(same.changed, false);
    assert.equal(same.formatted?.trim(), rust.trim());
    const checkClean = formatContract(source, "c.ts", {
      check: true,
      runner: () => ({ ok: true, stdout: rust, stderr: "" }),
    });
    assert.equal(checkClean.ok, true);
    const checkDirty = formatContract(source, "c.ts", {
      check: true,
      runner: () => ({ ok: true, stdout: "fn main() {}\n", stderr: "" }),
    });
    assert.equal(checkDirty.ok, false);
    assert.equal(checkDirty.changed, true);
    const print = formatContract(source, "c.ts", { runner: () => ({ ok: true, stdout: "fn main() {}\n", stderr: "" }) });
    assert.equal(print.ok, true);
    assert.equal(print.changed, true);
    assert.equal(print.formatted, "fn main() {}\n");
  });

  it("reports diagnostics without running rustfmt and explains a missing rustfmt", () => {
    let called = false;
    const invalid = formatContract("@contract\nexport class C { f(): void { nope(); } }\n", "c.ts", {
      runner: () => {
        called = true;
        return { ok: true, stdout: "", stderr: "" };
      },
    });
    assert.equal(invalid.ok, false);
    assert.equal(called, false);
    assert.ok(invalid.diagnostics.length > 0);

    const missing = formatContract(source, "c.ts", {
      runner: () => ({ ok: false, stdout: "", stderr: "", error: { code: "ENOENT" } as NodeJS.ErrnoException }),
    });
    assert.equal(missing.ok, false);
    assert.match(missing.toolOutput ?? "", /rustup component add rustfmt/);
  });
});

describe("cli: ergonomics commands", () => {
  it("init creates a project that checks clean and refuses to overwrite it", () => {
    const root = mkdtempSync(join(tmpdir(), "tsoroban-cli-init-"));
    const created = runCli(["init", "demo", "--out", "apps"], root);
    assert.equal(created.status, 0, created.stderr);
    assert.match(created.stdout, /created apps\/demo\/ \(basic template\)/);
    assert.match(created.stdout, /next:\n\s+tsoroban check apps\/demo\/demo\.ts/);
    const checked = runCli(["check", "apps/demo/demo.ts"], root);
    assert.equal(checked.status, 0, checked.stderr);
    const again = runCli(["init", "demo", "--out", "apps"], root);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /tsoroban: directory '.*demo' already exists and is not empty/);
  });

  it("explain prints a diagnostic entry and exits 2 for unknown codes", () => {
    const ok = runCli(["explain", "TSB003"]);
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /^TSB003 — /);
    assert.match(ok.stdout, /hints:\n\s+- /);
    const unknown = runCli(["explain", "TSB999"]);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown diagnostic code 'TSB999'/);
    assert.match(unknown.stderr, /known codes: TSB001/);
  });

  it("doctor prints checks and supports --json", () => {
    const text = runCli(["doctor"]);
    assert.ok(text.status === 0 || text.status === 1, `unexpected status ${text.status}`);
    assert.match(text.stdout, /node: v\d+\.\d+\.\d+ \(needs >= 22\.12\.0\)/);
    assert.match(text.stdout, /tsoroban doctor: \d+ ok, \d+ missing required, \d+ optional missing/);
    const json = runCli(["doctor", "--json"]);
    const report = JSON.parse(json.stdout) as { ok: boolean; checks: { name: string; ok: boolean }[] };
    assert.equal(typeof report.ok, "boolean");
    assert.deepEqual(
      report.checks.map((check) => check.name),
      ["node", "cargo", "wasm32v1-none", "stellar", "rustfmt"],
    );
    assert.equal(JSON.parse(json.stdout).ok ? 0 : 1, json.status);
  });

  it("fmt prints formatted Rust and --check reports when it differs", { skip: !hasRustfmt() }, () => {
    const printed = runCli(["fmt", counterExample]);
    assert.equal(printed.status, 0, printed.stderr);
    assert.match(printed.stdout, /^\/\/ @generated by tsoroban/);
    assert.match(printed.stdout, /pub fn increment/);
    const dirty = runCli(["fmt", counterExample, "--check"]);
    assert.equal(dirty.status, 1);
    assert.match(dirty.stderr, /is not rustfmt-clean/);
  });
});

describe("doctor: concurrent probes", () => {
  it("reports the same checks as the synchronous diagnose with an async runner", async () => {
    const results: Record<string, { ok: boolean; stdout: string; stderr: string }> = {
      cargo: { ok: true, stdout: "cargo 1.101.0\n", stderr: "" },
      rustup: { ok: true, stdout: "wasm32v1-none\n", stderr: "" },
      stellar: { ok: false, stdout: "", stderr: "command not found\n" },
      rustfmt: { ok: true, stdout: "rustfmt 1.12.0\n", stderr: "" },
    };
    const pending: string[] = [];
    const asyncRunner: AsyncDoctorRunner = (command) => {
      pending.push(command);
      return Promise.resolve(results[command] ?? { ok: false, stdout: "", stderr: "" });
    };
    const syncRunner: DoctorRunner = (command) => results[command] ?? { ok: false, stdout: "", stderr: "" };
    const report = await diagnoseAsync("24.21.0", asyncRunner);
    assert.deepEqual(report, diagnose("24.21.0", syncRunner));
    assert.deepEqual(pending.sort(), ["cargo", "rustfmt", "rustup", "stellar"]);
    assert.equal(report.ok, false);
  });
});
