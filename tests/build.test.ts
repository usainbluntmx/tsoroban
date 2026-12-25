import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildContract, type BuildToolRunner } from "../src/compiler/build.js";

const COUNTER = `@contract
export class Counter {
  @instance count: u32;

  @public
  increment(): u32 {
    const next: u32 = this.count + 1;
    this.count = next;
    return next;
  }
}
`;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "tsoroban-build-"));
}

describe("build: project scaffolding", () => {
  it("writes the cargo project without calling the Stellar CLI", () => {
    const outRoot = tempDir();
    const outcome = buildContract(COUNTER, "counter.ts", { outRoot, runStellar: false });
    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.diagnostics, []);
    assert.ok(outcome.rust);

    const dir = join(outRoot, "counter");
    assert.deepEqual(readdirSync(dir).sort(), [
      "Cargo.lock",
      "Cargo.toml",
      "line-map.json",
      "rust-toolchain.toml",
      "src",
    ]);
    assert.equal(existsSync(join(dir, "src", "lib.rs")), true);
    assert.equal(readFileSync(join(dir, "src", "lib.rs"), "utf8"), outcome.rust);
    assert.equal(
      outcome.wasmPath,
      join(dir, "target", "wasm32v1-none", "release", "counter.wasm"),
    );
  });

  it("pins soroban-sdk 30.1.0 and writes the release profile", () => {
    const outRoot = tempDir();
    buildContract(COUNTER, "counter.ts", { outRoot, runStellar: false });
    const cargo = readFileSync(join(outRoot, "counter", "Cargo.toml"), "utf8");
    assert.match(cargo, /^name = "counter"$/m);
    assert.match(cargo, /^soroban-sdk = "=30\.1\.0"$/m);
    assert.match(cargo, /^crate-type = \["cdylib"\]$/m);
    assert.match(cargo, /^overflow-checks = true$/m);
    assert.match(cargo, /^opt-level = "z"$/m);
    assert.match(cargo, /^lto = true$/m);
    assert.match(cargo, /^panic = "abort"$/m);
  });

  it("writes a rust-toolchain pinned to stable with the wasm target", () => {
    const outRoot = tempDir();
    buildContract(COUNTER, "counter.ts", { outRoot, runStellar: false });
    const toolchain = readFileSync(join(outRoot, "counter", "rust-toolchain.toml"), "utf8");
    assert.equal(
      toolchain,
      '[toolchain]\nchannel = "1.101.0"\ntargets = ["wasm32v1-none"]\n',
    );
  });

  it("kebab-cases the crate name for multi-word contracts", () => {
    const outRoot = tempDir();
    const source = `@contract\nexport class MyVault {\n  @instance x: u32;\n}\n`;
    const outcome = buildContract(source, "vault.ts", { outRoot, runStellar: false });
    assert.equal(outcome.ok, true);
    assert.match(outcome.wasmPath ?? "", /my_vault[/\\]target[/\\].*my_vault\.wasm$/);
    assert.match(
      readFileSync(join(outRoot, "my_vault", "Cargo.toml"), "utf8"),
      /^name = "my_vault"$/m,
    );
  });

  it("writes a line map with rust line to TypeScript line pairs", () => {
    const outRoot = tempDir();
    buildContract(COUNTER, "counter.ts", { outRoot, runStellar: false });
    const map = JSON.parse(
      readFileSync(join(outRoot, "counter", "line-map.json"), "utf8"),
    ) as Record<string, number>;
    assert.ok(Object.keys(map).length >= 3);
    for (const value of Object.values(map)) assert.equal(typeof value, "number");
  });

  it("does not touch the destination on validation errors", () => {
    const outRoot = tempDir();
    const outcome = buildContract(
      "@contract\nexport class C {\n  @instance a: Foo;\n}\n",
      "bad.ts",
      { outRoot, runStellar: false },
    );
    assert.equal(outcome.ok, false);
    assert.deepEqual(
      outcome.diagnostics.map((d) => d.code),
      ["TSB002"],
    );
    assert.deepEqual(readdirSync(outRoot), []);
  });
});

describe("build: Stellar CLI integration", () => {
  it("explains when the stellar binary is not on PATH", () => {
    const outRoot = tempDir();
    const emptyBin = tempDir();
    const previous = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      const outcome = buildContract(COUNTER, "counter.ts", { outRoot });
      assert.equal(outcome.ok, false);
      assert.match(outcome.toolOutput ?? "", /the Stellar CLI \('stellar'\) was not found on PATH/);
    } finally {
      process.env.PATH = previous;
    }
  });
});

describe("build: cached rebuilds", () => {
  function stubBuilder(): { runner: BuildToolRunner; calls: { manifest: string; cwd: string }[] } {
    const calls: { manifest: string; cwd: string }[] = [];
    const runner: BuildToolRunner = (manifest, cwd) => {
      calls.push({ manifest, cwd });
      writeFileSync(join(cwd, "counter.wasm"), Buffer.from("fake-wasm-bytes"));
      return { status: 0, stdout: "built with a stub\n", stderr: "" };
    };
    return { runner, calls };
  }

  it("skips the Stellar CLI when the generated Rust and the wasm are unchanged", () => {
    const outRoot = tempDir();
    const { runner, calls } = stubBuilder();

    const first = buildContract(COUNTER, "counter.ts", { outRoot, runner });
    assert.equal(first.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(first.wasmSize, "fake-wasm-bytes".length);
    const dir = join(outRoot, "counter");
    assert.equal(existsSync(join(dir, ".tsoroban-build.json")), true);

    const second = buildContract(COUNTER, "counter.ts", { outRoot, runner });
    assert.equal(second.ok, true);
    assert.equal(calls.length, 1, "second build must not call the runner");
    assert.equal(second.wasmHash, first.wasmHash);
    assert.equal(second.wasmSize, first.wasmSize);
    assert.match(second.toolOutput ?? "", /^cached build/);
  });

  it("rebuilds when the source changes, when forced, or when the wasm is tampered with", () => {
    const outRoot = tempDir();
    const { runner, calls } = stubBuilder();
    buildContract(COUNTER, "counter.ts", { outRoot, runner });
    assert.equal(calls.length, 1);

    const changed = COUNTER.replace("+ 1", "+ 2");
    buildContract(changed, "counter.ts", { outRoot, runner });
    assert.equal(calls.length, 2, "a changed source must rebuild");

    buildContract(changed, "counter.ts", { outRoot, runner, force: true });
    assert.equal(calls.length, 3, "--force must rebuild");

    const wasmPath = join(outRoot, "counter", "counter.wasm");
    writeFileSync(wasmPath, Buffer.from("tampered"));
    buildContract(changed, "counter.ts", { outRoot, runner });
    assert.equal(calls.length, 4, "a tampered wasm must rebuild");
  });

  it("invalidates the stamp when the Cargo.toml, Cargo.lock or toolchain hashes differ", () => {
    const outRoot = tempDir();
    const { runner, calls } = stubBuilder();
    buildContract(COUNTER, "counter.ts", { outRoot, runner });
    assert.equal(calls.length, 1);
    const dir = join(outRoot, "counter");
    const stampPath = join(dir, ".tsoroban-build.json");
    for (const field of ["cargoTomlHash", "cargoLockHash", "toolchainHash"]) {
      const stamp = JSON.parse(readFileSync(stampPath, "utf8")) as Record<string, unknown>;
      stamp[field] = "0".repeat(64);
      writeFileSync(stampPath, `${JSON.stringify(stamp)}\n`);
      buildContract(COUNTER, "counter.ts", { outRoot, runner });
    }
    assert.equal(calls.length, 4, "each mismatched project-file hash must force a rebuild");
    const cached = buildContract(COUNTER, "counter.ts", { outRoot, runner });
    assert.equal(calls.length, 4, "a matching stamp stays cached");
    assert.match(cached.toolOutput ?? "", /^cached build/);
  });

  it("rebuilds when the stamp or the wasm is missing", () => {
    const outRoot = tempDir();
    const { runner, calls } = stubBuilder();
    buildContract(COUNTER, "counter.ts", { outRoot, runner });
    assert.equal(calls.length, 1);

    const dir = join(outRoot, "counter");
    rmSync(join(dir, ".tsoroban-build.json"));
    buildContract(COUNTER, "counter.ts", { outRoot, runner });
    assert.equal(calls.length, 2, "a missing stamp must rebuild");

    rmSync(join(dir, "counter.wasm"));
    buildContract(COUNTER, "counter.ts", { outRoot, runner });
    assert.equal(calls.length, 3, "a missing wasm must rebuild");
  });

  it("does not treat a failed build as cacheable", () => {
    const outRoot = tempDir();
    const calls: number[] = [];
    const failing: BuildToolRunner = (_manifest, cwd) => {
      calls.push(1);
      writeFileSync(join(cwd, "counter.wasm"), Buffer.from("partial"));
      return { status: 1, stdout: "", stderr: "boom" };
    };
    const first = buildContract(COUNTER, "counter.ts", { outRoot, runner: failing });
    assert.equal(first.ok, false);
    assert.equal(existsSync(join(outRoot, "counter", ".tsoroban-build.json")), false);

    const { runner, calls: stubCalls } = stubBuilder();
    const second = buildContract(COUNTER, "counter.ts", { outRoot, runner });
    assert.equal(second.ok, true);
    assert.equal(stubCalls.length, 1);
    assert.equal(calls.length, 1);
  });
});
