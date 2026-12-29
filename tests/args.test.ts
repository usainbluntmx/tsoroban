import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseArgs, parseInvokeCall, UsageError } from "../src/args.js";

function usageError(argv: string[]): string {
  try {
    parseArgs(argv);
  } catch (error) {
    assert.ok(error instanceof UsageError, `expected UsageError, got ${String(error)}`);
    return error.message;
  }
  assert.fail(`expected UsageError for ${JSON.stringify(argv)}`);
}

describe("parseArgs", () => {
  it("returns help when there is no command", () => {
    assert.equal(parseArgs([]).action, "help");
  });

  for (const token of ["-h", "--help", "help"]) {
    it(`treats '${token}' as help`, () => {
      assert.equal(parseArgs([token]).action, "help");
    });
  }

  for (const token of ["-v", "--version", "version"]) {
    it(`treats '${token}' as version`, () => {
      assert.equal(parseArgs([token]).action, "version");
    });
  }

  it("rejects an unknown command", () => {
    assert.match(usageError(["frobnicate"]), /unknown command 'frobnicate'/);
  });

  it("accepts 'mcp' with no arguments", () => {
    const parsed = parseArgs(["mcp"]);
    assert.equal(parsed.action, "mcp");
    assert.equal(parsed.file, undefined);
  });

  it("rejects arguments after 'mcp'", () => {
    assert.match(usageError(["mcp", "extra"]), /'mcp' takes no arguments/);
    assert.match(usageError(["mcp", "--out", "x"]), /'mcp' takes no arguments/);
  });

  it("requires a file argument", () => {
    assert.match(usageError(["check"]), /'check' needs a <file\.ts> argument/);
    assert.match(usageError(["build"]), /'build' needs a <file\.ts> argument/);
    assert.match(usageError(["deploy"]), /'deploy' needs a <file\.ts> argument/);
    assert.match(usageError(["test"]), /'test' needs a <file\.ts> argument/);
  });

  it("parses check with a file", () => {
    const parsed = parseArgs(["check", "examples/token/token.ts"]);
    assert.equal(parsed.action, "check");
    assert.equal(parsed.file, "examples/token/token.ts");
    assert.deepEqual(parsed.flags, {});
    assert.deepEqual(parsed.passthrough, []);
  });

  it("parses build flags in both '--flag value' and '--flag=value' forms", () => {
    const withSpace = parseArgs(["build", "a.ts", "--out", "out", "--print-rust"]);
    assert.equal(withSpace.action, "build");
    assert.equal(withSpace.file, "a.ts");
    assert.deepEqual(withSpace.flags, { out: "out", "print-rust": true });

    const withEquals = parseArgs(["build", "a.ts", "--out=dist-ts", "--print-rust"]);
    assert.deepEqual(withEquals.flags, { out: "dist-ts", "print-rust": true });
  });

  it("collects constructor arguments after '--' for deploy", () => {
    const parsed = parseArgs([
      "deploy",
      "token.ts",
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
    ]);
    assert.equal(parsed.action, "deploy");
    assert.equal(parsed.file, "token.ts");
    assert.deepEqual(parsed.flags, {
      network: "testnet",
      source: "dev",
      alias: "my-token",
    });
    assert.deepEqual(parsed.passthrough, ["--admin", "GABC", "--amount", "5"]);
  });

  it("rejects '--' arguments for commands other than deploy and invoke", () => {
    assert.match(
      usageError(["check", "a.ts", "--", "--admin", "G"]),
      /only accepted by 'deploy' and 'invoke'/,
    );
    assert.match(
      usageError(["build", "a.ts", "--", "x"]),
      /only accepted by 'deploy' and 'invoke'/,
    );
  });

  it("parses invoke with --send and the function call after '--'", () => {
    const parsed = parseArgs([
      "invoke",
      "CAKGMPQL33MHPRONJH3BWIQIXGK3JSBNHMGIJUROM5KDQCJKFU3CKIYV",
      "--network",
      "testnet",
      "--source",
      "dev",
      "--send",
      "--",
      "balance",
      "--id",
      "GABC",
    ]);
    assert.equal(parsed.action, "invoke");
    assert.equal(parsed.file, "CAKGMPQL33MHPRONJH3BWIQIXGK3JSBNHMGIJUROM5KDQCJKFU3CKIYV");
    assert.deepEqual(parsed.flags, { network: "testnet", source: "dev", send: true });
    assert.deepEqual(parsed.passthrough, ["balance", "--id", "GABC"]);
    assert.match(usageError(["invoke"]), /'invoke' needs a <contract-id\|alias> argument/);
    assert.match(
      usageError(["deploy", "a.ts", "--network", "testnet", "--source", "dev", "--send"]),
      /'--send' is only accepted by 'invoke'/,
    );
    // The Stellar CLI tells the user to rerun with --send=yes; the CLI accepts that spelling too.
    const sendYes = parseArgs([
      "invoke",
      "CAKGMPQL33MHPRONJH3BWIQIXGK3JSBNHMGIJUROM5KDQCJKFU3CKIYV",
      "--network",
      "testnet",
      "--source",
      "dev",
      "--send=yes",
      "--",
      "balance",
      "--id",
      "GABC",
    ]);
    assert.deepEqual(sendYes.flags, { network: "testnet", source: "dev", send: true });
    assert.match(
      usageError([
        "invoke",
        "CAKGMPQL33MHPRONJH3BWIQIXGK3JSBNHMGIJUROM5KDQCJKFU3CKIYV",
        "--network",
        "testnet",
        "--source",
        "dev",
        "--send=maybe",
        "--",
        "balance",
      ]),
      /flag '--send' does not take a value/,
    );
  });

  it("turns the tokens after '--' into an invoke call", () => {
    assert.deepEqual(parseInvokeCall(["transfer", "--from", "GA", "--to", "GB", "--amount", "10"]), {
      fn: "transfer",
      args: { from: "GA", to: "GB", amount: "10" },
    });
    assert.deepEqual(parseInvokeCall(["balance"]), { fn: "balance", args: {} });
    assert.match(String(parseInvokeCall([])), /needs a function name after '--'/);
    assert.match(String(parseInvokeCall(["bad name"])), /not a valid contract function name/);
    assert.match(String(parseInvokeCall(["f", "from", "GA"])), /must be --name value pairs/);
    assert.match(String(parseInvokeCall(["f", "--from"])), /argument '--from' needs a value/);
    assert.match(String(parseInvokeCall(["f", "--a", "1", "--a", "2"])), /duplicate argument '--a'/);
  });

  it("rejects an unknown flag", () => {
    assert.match(usageError(["build", "a.ts", "--wat"]), /unknown flag '--wat'/);
  });

  it("rejects an unknown short option", () => {
    assert.match(usageError(["check", "-x", "a.ts"]), /unknown option '-x'/);
  });

  it("rejects a value flag without a value", () => {
    assert.match(usageError(["build", "a.ts", "--out"]), /flag '--out' needs a value/);
    assert.match(
      usageError(["build", "a.ts", "--out", "--print-rust"]),
      /flag '--out' needs a value/,
    );
    assert.match(usageError(["build", "a.ts", "--out="]), /flag '--out' needs a value/);
  });

  it("rejects a value on a boolean flag", () => {
    assert.match(
      usageError(["build", "a.ts", "--print-rust=yes"]),
      /flag '--print-rust' does not take a value/,
    );
  });

  it("rejects a second positional argument", () => {
    assert.match(usageError(["check", "a.ts", "b.ts"]), /unexpected argument 'b\.ts'/);
  });

  it("rejects an unknown network", () => {
    assert.match(
      usageError(["deploy", "a.ts", "--network", "devnet"]),
      /unknown network 'devnet'/,
    );
  });

  it("accepts every supported network", () => {
    for (const network of ["testnet", "mainnet", "futurenet", "localnet"]) {
      const parsed = parseArgs(["deploy", "a.ts", "--network", network]);
      assert.equal(parsed.flags["network"], network);
    }
  });
});
