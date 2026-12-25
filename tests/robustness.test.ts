import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";

/** Deterministic PRNG so failures are reproducible. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOKENS = [
  "@contract", "@client", "@event", "@union", "@error", "@instance", "@persistent", "@constructor",
  "export", "class", "interface", "enum", "Error", "C", "{", "}", "(", ")", "[", "]", "<", ">",
  ";", ",", ".", ":", "=", "==", "!=", "+", "-", "*", "/", "&&", "||", "!", "??", "=>",
  "if", "else", "while", "for", "of", "break", "continue", "switch", "case", "default", "return",
  "throw", "let", "const", "this", "requireAuth", "emit", "tryCall", "unwrapCall", "clientAt",
  "Result", "InvokeError", "Vec", "Map", "Address", "u32", "i128", "bool", "string", "Symbol",
  "x", "y", "foo", "Result.Ok", "Error.A", "1", "0n", '"s"', "", " ", "\n",
];

function randomProgram(rand: () => number): string {
  const length = 4 + Math.floor(rand() * 50);
  const parts: string[] = [];
  for (let i = 0; i < length; i += 1) {
    parts.push(TOKENS[Math.floor(rand() * TOKENS.length)] as string);
  }
  return parts.join(" ");
}

function mutate(source: string, rand: () => number): string {
  let text = source;
  const edits = 1 + Math.floor(rand() * 4);
  for (let i = 0; i < edits; i += 1) {
    const position = Math.floor(rand() * Math.max(1, text.length));
    const kind = Math.floor(rand() * 3);
    if (kind === 0) {
      const removeLength = 1 + Math.floor(rand() * 12);
      text = text.slice(0, position) + text.slice(position + removeLength);
    } else if (kind === 1) {
      const token = TOKENS[Math.floor(rand() * TOKENS.length)] as string;
      text = text.slice(0, position) + token + text.slice(position);
    } else {
      const from = Math.floor(rand() * Math.max(1, text.length));
      const to = Math.min(text.length, from + 1 + Math.floor(rand() * 20));
      text = text.slice(0, position) + text.slice(from, to) + text.slice(position);
    }
  }
  return text;
}

function assertWellFormed(source: string): void {
  let outcome: ReturnType<typeof checkSource>;
  try {
    outcome = checkSource(source, "fuzz.ts");
  } catch (error) {
    assert.fail(`checkSource threw on input:\n${source}\n\n${String(error)}`);
  }
  assert.ok(Array.isArray(outcome.diagnostics));
  for (const diagnostic of outcome.diagnostics) {
    assert.match(diagnostic.code, /^TSB\d{3}$/);
    assert.equal(typeof diagnostic.message, "string");
    assert.ok(diagnostic.line >= 1);
    assert.ok(diagnostic.col >= 1);
  }
}

describe("robustness", () => {
  it("never throws on random token sequences", () => {
    const rand = mulberry32(0xc0ffee);
    for (let i = 0; i < 250; i += 1) {
      assertWellFormed(randomProgram(rand));
    }
  });

  it("never throws on mutated valid contracts", () => {
    const rand = mulberry32(0x5eed);
    const names = ["token", "notes", "board", "registry", "escrow", "vault"];
    const sources = names.map((name) =>
      readFileSync(
        fileURLToPath(new URL(`../../examples/${name}/${name}.ts`, import.meta.url)),
        "utf8",
      ),
    );
    for (let i = 0; i < 200; i += 1) {
      const source = sources[Math.floor(rand() * sources.length)] as string;
      assertWellFormed(mutate(source, rand));
    }
  });

  it("reports diagnostics instead of crashing on truncated prefixes of an example", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../../examples/board/board.ts", import.meta.url)),
      "utf8",
    );
    for (let cut = 1; cut < source.length; cut += 37) {
      assertWellFormed(source.slice(0, cut));
    }
  });
});
