import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { VERSION } from "../src/version.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));

function example(name: string): string {
  return fileURLToPath(new URL(`../../examples/${name}`, import.meta.url));
}

function tempContract(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "tsoroban-"));
  const file = join(dir, "contract.ts");
  writeFileSync(file, source, "utf8");
  return file;
}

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
    assert.match(result.stdout, /Usage:\n\s+tsoroban <command> \[options\]/);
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

  it("requires --network for deploy", () => {
    const result = runCli(["deploy", "examples/token/token.ts", "--source", "dev"]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /'deploy' needs --network/);
  });

  it("requires --source for deploy", () => {
    const result = runCli(["deploy", "examples/token/token.ts", "--network", "testnet"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /'deploy' needs --source/);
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

describe("check", () => {
  for (const name of ["counter/counter.ts", "token/token.ts", "escrow/escrow.ts"]) {
    it(`prints ok for examples/${name}`, () => {
      const result = runCli(["check", example(name)]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "ok\n");
      assert.equal(result.stderr, "");
    });
  }

  it("prints formatted diagnostics and exits 1 for an invalid contract", () => {
    const file = tempContract(
      "@contract\nexport class C {\n  @instance a: Foo;\n}\n",
    );
    const result = runCli(["check", file]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^.*contract\.ts:3:\d+ TSB002 unknown type 'Foo'/);
  });

  it("exits 0 and still prints ok when there are only warnings", () => {
    const file = tempContract(
      "@contract\nexport class C {\n  @instance x: u32;\n  f(a: Address): void { this.x = 1; }\n}\n",
    );
    const result = runCli(["check", file]);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "ok\n");
    assert.match(result.stderr, /TSB100/);
  });

  it("exits 1 when the file cannot be read", () => {
    const result = runCli(["check", "/nonexistent/nope.ts"]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /tsoroban: cannot read '\/nonexistent\/nope\.ts'/);
  });
});
