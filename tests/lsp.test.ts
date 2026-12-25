import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  computeLspDiagnostics,
  encodeMessage,
  LspSession,
  parseMessages,
  type LspMessage,
} from "../src/lsp/server.js";

const lspPath = fileURLToPath(new URL("../src/lsp/stdio.js", import.meta.url));

const VALID = "@contract\nexport class C {\n  @instance x: u32;\n  get(): u32 { return this.x; }\n}\n";
const INVALID = "@contract\nexport class C {\n  @instance a: Foo;\n}\n";

describe("lsp: computeLspDiagnostics", () => {
  it("maps 1-based diagnostics to 0-based LSP ranges with severity, code and message", () => {
    const diagnostics = computeLspDiagnostics(INVALID, "/tmp/contract.ts");
    assert.equal(diagnostics.length, 1);
    const first = diagnostics[0];
    assert.ok(first);
    assert.equal(first.range.start.line, 2);
    assert.equal(first.range.start.character, 2);
    assert.equal(first.range.end.line, 2);
    assert.equal(first.range.end.character, 3);
    assert.equal(first.code, "TSB002");
    assert.equal(first.severity, 1);
    assert.equal(first.source, "tsoroban");
    assert.match(first.message, /unknown type 'Foo'/);
    assert.deepEqual(computeLspDiagnostics(VALID, "/tmp/contract.ts"), []);
  });

  it("marks TSB100 as a warning", () => {
    const warning = computeLspDiagnostics(
      "@contract\nexport class C {\n  @instance x: u32;\n  f(a: Address): void { this.x = 1; }\n}\n",
      "/tmp/contract.ts",
    );
    assert.ok(warning.some((diagnostic) => diagnostic.code === "TSB100" && diagnostic.severity === 2));
  });
});

describe("lsp: framing", () => {
  it("encodes Content-Length in bytes", () => {
    const message = encodeMessage({ jsonrpc: "2.0", method: "x", params: { text: "ñ" } });
    assert.match(message, /^Content-Length: \d+\r\n\r\n/);
    const [, body] = message.split("\r\n\r\n");
    assert.ok(body);
    const simple = encodeMessage({ a: 1 });
    const header = simple.slice(0, simple.indexOf("\r\n\r\n"));
    assert.equal(Number.parseInt(header.split(": ")[1] ?? "", 10), Buffer.byteLength('{"a":1}', "utf8"));
    assert.equal(Buffer.byteLength(body as string, "utf8"), Number.parseInt(message.slice(16), 10));
  });

  it("parses complete frames and keeps partial ones for the next chunk", () => {
    const first = encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const second = encodeMessage({ jsonrpc: "2.0", id: 2, method: "shutdown" });
    const combined = Buffer.from(first + second, "utf8");
    const cut = Buffer.byteLength(first, "utf8") + 10;
    const partial = parseMessages(combined.subarray(0, cut));
    assert.equal(partial.messages.length, 1);
    assert.equal(partial.messages[0]?.id, 1);
    assert.ok(partial.rest.length > 0);
    const done = parseMessages(Buffer.concat([partial.rest, combined.subarray(cut)]));
    assert.equal(done.messages.length, 1);
    assert.equal(done.messages[0]?.id, 2);
    assert.equal(done.rest.length, 0);
  });
});

describe("lsp: session", () => {
  function session(): { lsp: LspSession; sent: LspMessage[] } {
    const sent: LspMessage[] = [];
    return { lsp: new LspSession((message) => sent.push(message as LspMessage)), sent };
  }

  it("answers initialize, publishes diagnostics on open/change/close and handles shutdown/exit", () => {
    const { lsp, sent } = session();
    lsp.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const init = sent[0] as { id: number; result: { capabilities: { textDocumentSync: number }; serverInfo: { name: string } } };
    assert.equal(init.id, 1);
    assert.equal(init.result.capabilities.textDocumentSync, 1);
    assert.equal(init.result.serverInfo.name, "tsoroban-lsp");

    lsp.handle({ jsonrpc: "2.0", method: "initialized" });
    assert.equal(sent.length, 1);

    lsp.handle({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: { textDocument: { uri: "file:///tmp/contract.ts", languageId: "typescript", version: 1, text: INVALID } },
    });
    const opened = sent[1] as { method: string; params: { uri: string; diagnostics: { code: string }[] } };
    assert.equal(opened.method, "textDocument/publishDiagnostics");
    assert.equal(opened.params.uri, "file:///tmp/contract.ts");
    assert.equal(opened.params.diagnostics[0]?.code, "TSB002");

    lsp.handle({
      jsonrpc: "2.0",
      method: "textDocument/didChange",
      params: { textDocument: { uri: "file:///tmp/contract.ts" }, contentChanges: [{ text: VALID }] },
    });
    const changed = sent[2] as { params: { diagnostics: unknown[] } };
    assert.deepEqual(changed.params.diagnostics, []);

    lsp.handle({
      jsonrpc: "2.0",
      method: "textDocument/didClose",
      params: { textDocument: { uri: "file:///tmp/contract.ts" } },
    });
    assert.deepEqual((sent[3] as { params: { diagnostics: unknown[] } }).params.diagnostics, []);

    lsp.handle({ jsonrpc: "2.0", id: 2, method: "shutdown" });
    assert.equal(sent[4]?.id, 2);
    assert.equal(sent[4]?.result, null);
    assert.equal(lsp.handle({ jsonrpc: "2.0", method: "exit" }), "exit");
  });

  it("returns method-not-found errors for unknown requests and ignores unknown notifications", () => {
    const { lsp, sent } = session();
    lsp.handle({ jsonrpc: "2.0", id: 7, method: "textDocument/hover" });
    const error = sent[0] as { id: number; error: { code: number; message: string } };
    assert.equal(error.id, 7);
    assert.equal(error.error.code, -32601);
    assert.match(error.error.message, /method not found: textDocument\/hover/);
    lsp.handle({ jsonrpc: "2.0", method: "$/cancelRequest" });
    assert.equal(sent.length, 1);
  });
});

describe("lsp: stdio server", () => {
  it("speaks Content-Length framed JSON-RPC over stdio", () => {
    const frames = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "initialized" },
      {
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: { textDocument: { uri: "file:///tmp/contract.ts", languageId: "typescript", version: 1, text: INVALID } },
      },
      { jsonrpc: "2.0", id: 2, method: "shutdown" },
      { jsonrpc: "2.0", method: "exit" },
    ]
      .map((message) => encodeMessage(message))
      .join("");
    const result = spawnSync(process.execPath, [lspPath], { input: frames, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const parsed = parseMessages(Buffer.from(result.stdout, "utf8"));
    assert.equal(parsed.messages.length, 3);
    const init = parsed.messages[0] as { id: number; result: { capabilities: { textDocumentSync: number } } };
    assert.equal(init.id, 1);
    assert.equal(init.result.capabilities.textDocumentSync, 1);
    const published = parsed.messages[1] as { method: string; params: { diagnostics: { code: string }[] } };
    assert.equal(published.method, "textDocument/publishDiagnostics");
    assert.equal(published.params.diagnostics[0]?.code, "TSB002");
    const shutdown = parsed.messages[2] as { id: number };
    assert.equal(shutdown.id, 2);
  });
});
