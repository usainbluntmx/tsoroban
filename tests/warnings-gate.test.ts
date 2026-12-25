import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { parseArgs, UsageError } from "../src/args.js";
import { buildContract, type BuildOptions } from "../src/compiler/build.js";
import { deployContract } from "../src/compiler/deploy.js";
import { runBuildTool, runDeployTool } from "../src/mcp/tools.js";

const WARNING_SOURCE = `@contract
export class C {
  @instance fee: u32;
  setFee(fee: u32): void {
    this.fee = fee;
  }
}
`;

const SAFE_SOURCE = WARNING_SOURCE.replace("  setFee", "  @public\n  setFee");

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function usageError(argv: string[]): string {
  try {
    parseArgs(argv);
  } catch (error) {
    assert.ok(error instanceof UsageError);
    return error.message;
  }
  return "";
}

describe("warning gate: CLI flags", () => {
  it("accepts --deny-warnings on build and deploy", () => {
    assert.equal(parseArgs(["build", "a.ts", "--deny-warnings"]).flags["deny-warnings"], true);
    assert.equal(
      parseArgs(["deploy", "a.ts", "--network", "testnet", "--source", "dev", "--deny-warnings"])
        .flags["deny-warnings"],
      true,
    );
    assert.equal(
      parseArgs(["deploy", "a.ts", "--network", "mainnet", "--source", "dev", "--allow-warnings"])
        .flags["allow-warnings"],
      true,
    );
  });

  it("rejects the flags on other commands and when combined", () => {
    assert.match(usageError(["check", "a.ts", "--deny-warnings"]), /only accepted by 'build' and 'deploy'/);
    assert.match(usageError(["build", "a.ts", "--allow-warnings"]), /only accepted by 'deploy'/);
    assert.match(
      usageError(["deploy", "a.ts", "--network", "mainnet", "--source", "dev", "--deny-warnings", "--allow-warnings"]),
      /either '--deny-warnings' or '--allow-warnings'/,
    );
  });
});

describe("warning gate: build and deploy", () => {
  it("refuses to build on warnings when denyWarnings is set, before touching the project", () => {
    const outRoot = mkdtempSync(join(tmpdir(), "tsoroban-deny-"));
    const outcome = buildContract(WARNING_SOURCE, "c.ts", { outRoot, denyWarnings: true });
    assert.equal(outcome.ok, false);
    assert.ok(outcome.diagnostics.some((d) => d.code === "TSB100"));
    assert.match(outcome.toolOutput ?? "", /refusing to build/);
    assert.equal(outcome.rust, undefined);
  });

  it("builds warnings when they are not denied or the method is @public", () => {
    const outRoot = mkdtempSync(join(tmpdir(), "tsoroban-deny-"));
    const allowed = buildContract(WARNING_SOURCE, "c.ts", { outRoot, runStellar: false });
    assert.equal(allowed.ok, true);
    assert.ok(allowed.diagnostics.some((d) => d.code === "TSB100"));
    const publicOut = buildContract(SAFE_SOURCE, "c.ts", { outRoot, runStellar: false, denyWarnings: true });
    assert.equal(publicOut.ok, true);
    assert.deepEqual(publicOut.diagnostics, []);
  });

  it("forwards denyWarnings from deployContract to the build", () => {
    const captured: BuildOptions[] = [];
    const buildRunner = (_source: string, _file: string, options: BuildOptions) => {
      captured.push(options);
      return { diagnostics: [], ok: false, toolOutput: "stub" };
    };
    const base = {
      outRoot: "out",
      network: "testnet",
      source: "dev",
      ctorArgs: [],
      buildRunner,
    };
    deployContract(WARNING_SOURCE, "c.ts", { ...base, denyWarnings: true });
    deployContract(WARNING_SOURCE, "c.ts", { ...base, denyAuthWarnings: true });
    deployContract(WARNING_SOURCE, "c.ts", base);
    assert.equal(captured[0]?.denyWarnings, true);
    assert.equal(captured[1]?.denyAuthWarnings, true);
    assert.equal(captured[2]?.denyWarnings, undefined);
    assert.equal(captured[2]?.denyAuthWarnings, undefined);
  });

  it("CLI build --deny-warnings fails on TSB100 without calling the Stellar CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "tsoroban-cli-deny-"));
    const file = join(dir, "c.ts");
    writeFileSync(file, WARNING_SOURCE, "utf8");
    const result = spawnSync(process.execPath, [cliPath, "build", file, "--deny-warnings", "--out", join(dir, "out")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TSB100/);
    assert.match(result.stderr, /refusing to build/);
  });
});

describe("warning gate: MCP tools deny warnings by default", () => {
  it("refuses tsoroban_build on warnings unless allowWarnings is true", () => {
    const denied = runBuildTool({ code: WARNING_SOURCE, compile: false, out: mkdtempSync(join(tmpdir(), "mcp-deny-")) });
    assert.equal(denied.ok, false);
    assert.ok(denied.diagnostics.some((line) => line.includes("TSB100")));
    assert.match(denied.toolOutput ?? "", /refusing to build/);
    const allowed = runBuildTool({
      code: WARNING_SOURCE,
      compile: false,
      allowWarnings: true,
      out: mkdtempSync(join(tmpdir(), "mcp-allow-")),
    });
    assert.equal(allowed.ok, true);
  });

  it("forwards denyWarnings from tsoroban_deploy to the build unless allowWarnings is true", () => {
    const captured: BuildOptions[] = [];
    const deps = {
      buildRunner: (_source: string, _file: string, options: BuildOptions) => {
        captured.push(options);
        return { diagnostics: [], ok: false, toolOutput: "stub" };
      },
    };
    runDeployTool({ code: WARNING_SOURCE, network: "testnet", identity: "dev" }, deps);
    runDeployTool({ code: WARNING_SOURCE, network: "testnet", identity: "dev", allowWarnings: true }, deps);
    assert.equal(captured[0]?.denyAuthWarnings, true);
    assert.equal(captured[1]?.denyAuthWarnings, undefined);
  });
});
