import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { VERSION } from "../src/version.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));

function runCli(args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
}

describe("version", () => {
  it("matches package.json", () => {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
    assert.equal(VERSION, pkg.version);
  });
});

describe("cli", () => {
  it("prints the version with --version", () => {
    const result = runCli(["--version"]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), VERSION);
    assert.equal(result.stderr, "");
  });

  it("prints usage with --help and exits 0", () => {
    const result = runCli(["--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^tsoroban \d+\.\d+\.\d+ — write Soroban contracts in TypeScript/);
    assert.match(result.stdout, /Usage:\n\s+tsoroban <command> <file\.ts>/);
    assert.equal(result.stderr, "");
  });

  it("prints usage when no arguments are given", () => {
    const result = runCli([]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Usage:/);
  });

  it("exits 2 and explains the problem on a usage error", () => {
    const result = runCli(["frobnicate"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /tsoroban: unknown command 'frobnicate'/);
    assert.equal(result.stdout, "");
  });

  it("reports that check is not implemented yet and exits 1", () => {
    const result = runCli(["check", "examples/token/token.ts"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /'check' command is not implemented yet/);
  });

  it("ships an executable bin entry that exists after build", () => {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      bin: Record<string, string>;
    };
    const bin = pkg.bin["tsoroban"];
    assert.ok(bin, "package.json must expose a tsoroban bin");
    assert.equal(bin, "dist/src/cli.js");
    const binPath = fileURLToPath(new URL("../../" + bin, import.meta.url));
    assert.ok(existsSync(binPath), `${binPath} must exist after npm run build`);
    const firstLine = readFileSync(binPath, "utf8").split("\n")[0];
    assert.equal(firstLine, "#!/usr/bin/env node");
  });
});
