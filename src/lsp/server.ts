import { checkSource } from "../compiler/check.js";
import { VERSION } from "../version.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: number;
  code: string;
  source: string;
  message: string;
}

/** Turns compiler diagnostics into LSP diagnostics (0-based lines and characters). */
export function computeLspDiagnostics(source: string, file: string): LspDiagnostic[] {
  const outcome = checkSource(source, file);
  return outcome.diagnostics.map((diagnostic) => {
    const line = Math.max(0, diagnostic.line - 1);
    const character = Math.max(0, diagnostic.col - 1);
    return {
      range: {
        start: { line, character },
        end: { line, character: character + 1 },
      },
      severity: diagnostic.severity === "warning" ? 2 : 1,
      code: diagnostic.code,
      source: "tsoroban",
      message: diagnostic.message,
    };
  });
}

function uriToFile(uri: string): string {
  if (!uri.startsWith("file://")) return "contract.ts";
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return "contract.ts";
  }
}

export interface LspMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

export class LspSession {
  private readonly documents = new Map<string, string>();

  constructor(private readonly send: (message: unknown) => void) {}

  /** Handles one message; returns "exit" when the client asked the server to stop. */
  handle(message: LspMessage): "exit" | undefined {
    const { id, method, params } = message;
    if (method === undefined) return undefined;
    const hasId = id !== undefined;
    const reply = (result: unknown): void => {
      this.send({ jsonrpc: "2.0", id, result });
    };
    switch (method) {
      case "initialize":
        reply({
          capabilities: { textDocumentSync: 1 },
          serverInfo: { name: "tsoroban-lsp", version: VERSION },
        });
        return undefined;
      case "initialized":
        return undefined;
      case "shutdown":
        if (hasId) reply(null);
        return undefined;
      case "exit":
        return "exit";
      case "textDocument/didOpen": {
        const paramsTyped = params as
          | { textDocument?: { uri?: string; text?: string } }
          | undefined;
        const uri = paramsTyped?.textDocument?.uri;
        const text = paramsTyped?.textDocument?.text;
        if (typeof uri === "string" && typeof text === "string") {
          this.documents.set(uri, text);
          this.publish(uri, this.diagnosticsFor(uri, text));
        }
        return undefined;
      }
      case "textDocument/didChange": {
        const paramsTyped = params as
          | { textDocument?: { uri?: string }; contentChanges?: { text?: string }[] }
          | undefined;
        const uri = paramsTyped?.textDocument?.uri;
        const changes = paramsTyped?.contentChanges ?? [];
        const last = changes[changes.length - 1];
        if (typeof uri === "string" && typeof last?.text === "string") {
          this.documents.set(uri, last.text);
          this.publish(uri, this.diagnosticsFor(uri, last.text));
        }
        return undefined;
      }
      case "textDocument/didClose": {
        const paramsTyped = params as { textDocument?: { uri?: string } } | undefined;
        const uri = paramsTyped?.textDocument?.uri;
        if (typeof uri === "string") {
          this.documents.delete(uri);
          this.publish(uri, []);
        }
        return undefined;
      }
      default:
        if (hasId) {
          this.send({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `method not found: ${method}` },
          });
        }
        return undefined;
    }
  }

  private diagnosticsFor(uri: string, text: string): LspDiagnostic[] {
    return computeLspDiagnostics(text, uriToFile(uri));
  }

  private publish(uri: string, diagnostics: LspDiagnostic[]): void {
    this.send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: { uri, diagnostics },
    });
  }
}

export function encodeMessage(message: unknown): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

export function parseMessages(buffer: Buffer): { messages: LspMessage[]; rest: Buffer } {
  const messages: LspMessage[] = [];
  let rest = buffer;
  for (;;) {
    const headerEnd = rest.indexOf("\r\n\r\n");
    if (headerEnd === -1) break;
    const header = rest.subarray(0, headerEnd).toString("utf8");
    const match = /content-length:\s*(\d+)/i.exec(header);
    const start = headerEnd + 4;
    if (!match) {
      rest = rest.subarray(start);
      continue;
    }
    const length = Number.parseInt(match[1] as string, 10);
    if (rest.length < start + length) break;
    const body = rest.subarray(start, start + length).toString("utf8");
    rest = rest.subarray(start + length);
    try {
      messages.push(JSON.parse(body) as LspMessage);
    } catch {
      // ignore malformed JSON frames
    }
  }
  return { messages, rest };
}

export function startLspServer(): void {
  const session = new LspSession((message) => {
    process.stdout.write(encodeMessage(message));
  });
  let buffer: Buffer = Buffer.alloc(0);
  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    const { messages, rest } = parseMessages(buffer);
    buffer = rest;
    for (const message of messages) {
      if (session.handle(message) === "exit") process.exit(0);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
