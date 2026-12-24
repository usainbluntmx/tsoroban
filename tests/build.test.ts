import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildContract } from "../src/compiler/build.js";

const COUNTER = `@contract
export class Counter {
  @instance count: u32;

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
      '[toolchain]\nchannel = "stable"\ntargets = ["wasm32v1-none"]\n',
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
