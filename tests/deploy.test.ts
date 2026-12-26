import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BuildOutcome } from "../src/compiler/build.js";
import {
  deployArgs,
  deployContract,
  parseContractId,
  parseTransactionHash,
  type StellarRunResult,
} from "../src/compiler/deploy.js";

const SAMPLE_OUTPUT = `🔗 https://lab.stellar.org/r/testnet/contract/CCWRCNHANEK5IANJOJRFHJU5YKKIYEZOUWN22YJMGU64YBPAXV63X2EN
✅ Deployed!
CCWRCNHANEK5IANJOJRFHJU5YKKIYEZOUWN22YJMGU64YBPAXV63X2EN`;

const CONTRACT_ID = "CCWRCNHANEK5IANJOJRFHJU5YKKIYEZOUWN22YJMGU64YBPAXV63X2EN";

const TX_HASH = "bf6d00d898339a59cb81ba707d2eb3f35264fcb2f4d6875d6fc3b38b71902234";
const OUTPUT_WITH_TX = `ℹ️  Uploading contract WASM…
🌎 Sending transaction…
🔗 https://stellar.expert/explorer/testnet/tx/${TX_HASH}
🔗 https://lab.stellar.org/r/testnet/contract/${CONTRACT_ID}
✅ Deployed!
${CONTRACT_ID}`;

const STUB_BUILD: BuildOutcome = {
  diagnostics: [],
  ok: true,
  rust: "// stub",
  wasmPath: "/tmp/tsoroban-out/token/token.wasm",
  wasmSize: 3254,
  wasmHash: "abc123",
};

function stubBuild(): BuildOutcome {
  return STUB_BUILD;
}

function fakeRunner(result: StellarRunResult): {
  runner: (args: string[], cwd: string) => StellarRunResult;
  calls: { args: string[]; cwd: string }[];
} {
  const calls: { args: string[]; cwd: string }[] = [];
  return {
    calls,
    runner: (args, cwd) => {
      calls.push({ args, cwd });
      return result;
    },
  };
}

describe("deploy: argument and output parsing", () => {
  it("builds the stellar contract deploy argv", () => {
    assert.deepEqual(
      deployArgs("/abs/out/token/token.wasm", {
        network: "testnet",
        source: "dev",
        alias: "my-token",
        ctorArgs: ["--admin", "GABC", "--amount", "5"],
      }),
      [
        "contract",
        "deploy",
        "--wasm",
        "/abs/out/token/token.wasm",
        "--network",
        "testnet",
        "--source",
        "dev",
        "--alias",
        "my-token",
        "--",
        "--admin",
        "GABC",
        "--amount",
        "5",
      ],
    );
  });

  it("omits --alias and the constructor separator when not needed", () => {
    assert.deepEqual(
      deployArgs("/abs/counter.wasm", {
        network: "testnet",
        source: "dev",
        ctorArgs: [],
      }),
      [
        "contract",
        "deploy",
        "--wasm",
        "/abs/counter.wasm",
        "--network",
        "testnet",
        "--source",
        "dev",
      ],
    );
  });

  it("extracts the contract id from deploy output", () => {
    assert.equal(parseContractId(SAMPLE_OUTPUT), CONTRACT_ID);
    assert.equal(parseContractId(`${SAMPLE_OUTPUT}\n`), CONTRACT_ID);
  });

  it("returns undefined when there is no contract id", () => {
    assert.equal(parseContractId("✅ Deployed!\n"), undefined);
    assert.equal(parseContractId("CBAD"), undefined);
  });

  it("extracts the deploy transaction hash from the explorer link", () => {
    assert.equal(parseTransactionHash(OUTPUT_WITH_TX), TX_HASH);
    assert.equal(parseTransactionHash(SAMPLE_OUTPUT), undefined);
    // A new wasm is uploaded and then deployed: the deploy is the last link.
    const upload = `🔗 https://stellar.expert/explorer/testnet/tx/${"a".repeat(64)}\n`;
    assert.equal(parseTransactionHash(upload + OUTPUT_WITH_TX), TX_HASH);
  });
});

describe("deploy: orchestration", () => {
  it("deploys the built wasm and returns the contract id", () => {
    const fake = fakeRunner({ status: 0, stdout: SAMPLE_OUTPUT, stderr: "" });
    const outcome = deployContract("@contract\nexport class C {}\n", "c.ts", {
      outRoot: "/tmp/tsoroban-out",
      network: "testnet",
      source: "dev",
      alias: "my-token",
      ctorArgs: ["--admin", "GABC"],
      buildRunner: stubBuild,
      runner: fake.runner,
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.contractId, CONTRACT_ID);
    assert.equal(outcome.transactionHash, undefined);
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(fake.calls[0]?.args, [
      "contract",
      "deploy",
      "--wasm",
      "/tmp/tsoroban-out/token/token.wasm",
      "--network",
      "testnet",
      "--source",
      "dev",
      "--alias",
      "my-token",
      "--",
      "--admin",
      "GABC",
    ]);
  });

  it("returns the deploy transaction hash when the CLI prints it", () => {
    const fake = fakeRunner({ status: 0, stdout: OUTPUT_WITH_TX, stderr: "" });
    const outcome = deployContract("@contract\nexport class C {}\n", "c.ts", {
      outRoot: "/tmp/tsoroban-out",
      network: "testnet",
      source: "dev",
      ctorArgs: [],
      buildRunner: stubBuild,
      runner: fake.runner,
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.contractId, CONTRACT_ID);
    assert.equal(outcome.transactionHash, TX_HASH);
  });

  it("reports the Stellar output when deploy fails", () => {
    const fake = fakeRunner({
      status: 1,
      stdout: "",
      stderr: "error: HostError: Error(Contract, #2)",
    });
    const outcome = deployContract("@contract\nexport class C {}\n", "c.ts", {
      outRoot: "/tmp/out",
      network: "testnet",
      source: "dev",
      ctorArgs: [],
      buildRunner: stubBuild,
      runner: fake.runner,
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.contractId, undefined);
    assert.match(outcome.toolOutput ?? "", /HostError: Error\(Contract, #2\)/);
  });

  it("explains when the stellar binary is missing", () => {
    const enoent = Object.assign(new Error("spawn stellar ENOENT"), {
      code: "ENOENT",
    }) as NodeJS.ErrnoException;
    const outcome = deployContract("@contract\nexport class C {}\n", "c.ts", {
      outRoot: "/tmp/out",
      network: "testnet",
      source: "dev",
      ctorArgs: [],
      buildRunner: stubBuild,
      runner: () => ({ status: null, stdout: "", stderr: "", error: enoent }),
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.toolOutput ?? "", /not found on PATH/);
  });

  it("fails when the deploy output has no contract id", () => {
    const fake = fakeRunner({ status: 0, stdout: "✅ Deployed!\n", stderr: "" });
    const outcome = deployContract("@contract\nexport class C {}\n", "c.ts", {
      outRoot: "/tmp/out",
      network: "testnet",
      source: "dev",
      ctorArgs: [],
      buildRunner: stubBuild,
      runner: fake.runner,
    });
    assert.equal(outcome.ok, false);
    assert.match(outcome.toolOutput ?? "", /no contract id/);
  });

  it("does not call the CLI when the build fails", () => {
    const fake = fakeRunner({ status: 0, stdout: SAMPLE_OUTPUT, stderr: "" });
    const outcome = deployContract("@contract\nexport class C {}\n", "c.ts", {
      outRoot: "/tmp/out",
      network: "testnet",
      source: "dev",
      ctorArgs: [],
      buildRunner: () => ({ diagnostics: [], ok: false, toolOutput: "build failed" }),
      runner: fake.runner,
    });
    assert.equal(outcome.ok, false);
    assert.equal(fake.calls.length, 0);
  });
});
