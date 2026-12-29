import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  exampleSource,
  invokeArgs,
  languageReference,
  listExamples,
  runBuildTool,
  runCheckTool,
  runDeployTool,
  runInvokeTool,
  runTestTool,
} from "../src/mcp/tools.js";

const VALID_SOURCE = `@contract
export class C {
  @instance x: u32;
  get(): u32 { return this.x; }
}
`;

const STUB_BUILD = {
  diagnostics: [],
  ok: true,
  rust: "// rust",
  wasmPath: "/tmp/stub/c.wasm",
  wasmSize: 123,
  wasmHash: "hash123",
};
const CONTRACT_ID = "CCWRCNHANEK5IANJOJRFHJU5YKKIYEZOUWN22YJMGU64YBPAXV63X2EN";

describe("mcp tools: check", () => {
  it("accepts a valid contract given as code", () => {
    const result = runCheckTool({ code: VALID_SOURCE });
    assert.equal(result.ok, true);
    assert.deepEqual(result.diagnostics, []);
  });

  it("reports diagnostics and ok=false for an invalid contract", () => {
    const result = runCheckTool({ code: "export const x = 1;" });
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics.length, 1);
    assert.match(result.diagnostics[0] ?? "", /contract\.ts:1:1 TSB001 /);
  });

  it("reads a contract from a file path", () => {
    const result = runCheckTool({ file: "examples/counter/counter.ts" });
    assert.equal(result.ok, true);
  });

  it("requires code or file", () => {
    assert.throws(() => runCheckTool({}), /provide either 'code'/);
  });
});

describe("mcp tools: build", () => {
  it("emits the Rust project without compiling when compile=false", () => {
    const result = runBuildTool({
      code: VALID_SOURCE,
      out: "/tmp/tsoroban-mcp-test",
      compile: false,
      includeRust: true,
    });
    assert.equal(result.ok, true);
    assert.ok(result.rust?.includes("pub struct C;"));
    assert.equal(result.wasmPath, undefined);
    assert.equal(result.wasmSize, undefined);
  });

  it("stops at diagnostics and never writes a project when the source is invalid", () => {
    const result = runBuildTool({ code: "export const x = 1;", out: "/tmp/tsoroban-mcp-test" });
    assert.equal(result.ok, false);
    assert.equal(result.rust, undefined);
    assert.ok(result.diagnostics.some((line) => line.includes("TSB001")));
  });
});

describe("mcp tools: deploy", () => {
  const stubRunner = (args: string[], cwd: string) => {
    assert.ok(args.includes("deploy"));
    assert.ok(cwd.length > 0);
    return { status: 0, stdout: `Deploying...\n${CONTRACT_ID}\n`, stderr: "" };
  };

  it("returns the parsed contract id and the wasm fields", () => {
    const result = runDeployTool(
      {
        code: VALID_SOURCE,
        network: "testnet",
        identity: "dev",
        alias: "probe",
        ctorArgs: ["--limit", "10"],
        out: "/tmp/tsoroban-mcp-test",
      },
      { runner: stubRunner, buildRunner: () => STUB_BUILD },
    );
    assert.equal(result.ok, true);
    assert.equal(result.contractId, CONTRACT_ID);
    assert.equal(result.wasmHash, "hash123");
    assert.equal(result.wasmSize, 123);
  });

  it("fails with toolOutput when the CLI prints no contract id", () => {
    const result = runDeployTool(
      { code: VALID_SOURCE, network: "testnet", identity: "dev" },
      {
        runner: () => ({ status: 0, stdout: "something went wrong", stderr: "" }),
        buildRunner: () => STUB_BUILD,
      },
    );
    assert.equal(result.ok, false);
    assert.match(result.toolOutput ?? "", /no contract id/);
  });

  it("rejects an unknown network and an empty identity", () => {
    assert.throws(
      () => runDeployTool({ code: VALID_SOURCE, network: "devnet", identity: "dev" }),
      /unknown network 'devnet'/,
    );
    assert.throws(
      () => runDeployTool({ code: VALID_SOURCE, network: "testnet", identity: "  " }),
      /'identity' is required/,
    );
  });
});

describe("mcp tools: test", () => {
  it("returns the cargo test summary", () => {
    const result = runTestTool(
      { code: VALID_SOURCE, out: "/tmp/tsoroban-mcp-test" },
      {
        runner: () => ({
          status: 0,
          stdout: "test result: ok. 3 passed; 0 failed; 0 ignored",
          stderr: "",
        }),
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.passed, 3);
  });

  it("reports a failing cargo run as not ok", () => {
    const result = runTestTool(
      { code: VALID_SOURCE, out: "/tmp/tsoroban-mcp-test" },
      {
        runner: () => ({
          status: 101,
          stdout: "test result: FAILED. 2 passed; 1 failed; 0 ignored",
          stderr: "",
        }),
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.failed, 1);
  });
});

describe("mcp tools: invoke", () => {
  it("builds the stellar contract invoke arguments", () => {
    const args = invokeArgs({
      contractId: CONTRACT_ID,
      fn: "transfer",
      args: { from: "GAAA", to: "GBBB", amount: 5 },
      network: "testnet",
      identity: "dev",
      send: true,
    });
    assert.deepEqual(args, [
      "contract",
      "invoke",
      "--id",
      CONTRACT_ID,
      "--network",
      "testnet",
      "--send=yes",
      "--source",
      "dev",
      "--",
      "transfer",
      "--from",
      "GAAA",
      "--to",
      "GBBB",
      "--amount",
      "5",
    ]);
  });

  it("omits --send=yes for a simulated read", () => {
    const args = invokeArgs({
      contractId: "tso-token",
      fn: "balance",
      args: { owner: "GAAA" },
      network: "testnet",
      identity: "dev",
    });
    assert.ok(!args.includes("--send=yes"));
    assert.ok(args.includes("tso-token"));
  });

  it("returns stdout and ok from the runner", () => {
    const result = runInvokeTool(
      { contractId: "tso-token", fn: "balance", args: { owner: "GAAA" }, network: "testnet", identity: "dev" },
      { runner: () => ({ status: 0, stdout: '"1000"\n', stderr: "" }) },
    );
    assert.equal(result.ok, true);
    assert.equal(result.stdout, '"1000"');
  });

  it("validates the contract id, function name and identity", () => {
    const base = { contractId: CONTRACT_ID, fn: "balance", network: "testnet", identity: "dev" };
    assert.throws(() => runInvokeTool({ ...base, contractId: "not an id" }), /neither a contract id/);
    assert.throws(() => runInvokeTool({ ...base, fn: "bad name" }), /not a valid contract function name/);
    assert.throws(() => runInvokeTool({ ...base, identity: "" }), /'identity' is required/);
    assert.throws(
      () => runInvokeTool({ ...base, network: "nowhere" }),
      /unknown network 'nowhere'/,
    );
  });
});

describe("mcp tools: reference material", () => {
  it("returns the language reference", () => {
    const reference = languageReference();
    assert.match(reference, /## Structs/);
    assert.match(reference, /TSB017/);
  });

  it("lists the ten examples", () => {
    assert.deepEqual(
      listExamples().map((example) => example.name),
      ["board", "counter", "escrow", "notes", "order", "registry", "sep41", "staking", "token", "vault"],
    );
  });

  it("returns one example source and rejects unknown or unsafe names", () => {
    assert.match(exampleSource("registry").source, /class Registry/);
    assert.throws(() => exampleSource("missing"), /unknown example 'missing'/);
    assert.throws(() => exampleSource("../secrets"), /unknown example/);
  });
});

describe("mcp server over stdio", () => {
  it("lists the tools, checks code and serves the language reference", async () => {
    const entry = fileURLToPath(new URL("../src/mcp/stdio.js", import.meta.url));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      cwd: process.cwd(),
    });
    const client = new Client({ name: "tsoroban-test", version: "0.0.1" });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name).sort();
      assert.deepEqual(names, [
        "tsoroban_build",
        "tsoroban_check",
        "tsoroban_deploy",
        "tsoroban_examples",
        "tsoroban_explain",
        "tsoroban_invoke",
        "tsoroban_language",
        "tsoroban_test",
      ]);

      const explained = await client.callTool({
        name: "tsoroban_explain",
        arguments: { code: "TSB011" },
      });
      const explainedPayload = JSON.parse((explained.content as { text: string }[])[0]?.text ?? "{}");
      assert.equal(explainedPayload.ok, true);
      assert.equal(explainedPayload.code, "TSB011");
      assert.ok((explainedPayload.hints as string[]).length > 0);

      const valid = await client.callTool({
        name: "tsoroban_check",
        arguments: { code: VALID_SOURCE },
      });
      const validPayload = JSON.parse((valid.content as { text: string }[])[0]?.text ?? "{}");
      assert.equal(validPayload.ok, true);
      assert.equal(valid.isError ?? false, false);

      const invalid = await client.callTool({
        name: "tsoroban_check",
        arguments: { code: "export const x = 1;" },
      });
      assert.equal(invalid.isError, true);
      const invalidPayload = JSON.parse((invalid.content as { text: string }[])[0]?.text ?? "{}");
      assert.equal(invalidPayload.ok, false);
      assert.match(invalidPayload.diagnostics[0], /TSB001/);

      const examples = await client.callTool({ name: "tsoroban_examples", arguments: {} });
      const examplesPayload = JSON.parse((examples.content as { text: string }[])[0]?.text ?? "[]");
      assert.ok(
        (examplesPayload as { name: string }[]).some((example) => example.name === "registry"),
      );

      const language = await client.callTool({ name: "tsoroban_language", arguments: {} });
      const languageText = (language.content as { text: string }[])[0]?.text ?? "";
      assert.match(languageText, /## Structs/);
    } finally {
      await client.close();
    }
  });
});
