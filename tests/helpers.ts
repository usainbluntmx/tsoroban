import { checkSource } from "../src/compiler/check.js";
import type { Diagnostic } from "../src/diagnostics.js";

export function diagnosticsOf(source: string, file = "test.ts"): Diagnostic[] {
  return checkSource(source, file).diagnostics;
}

export function codesOf(source: string, file = "test.ts"): string[] {
  return diagnosticsOf(source, file).map((d) => d.code);
}

export function contract(body: string, prelude = ""): string {
  const head = prelude.length > 0 ? `${prelude}\n` : "";
  return `${head}@contract\nexport class C {\n${body}\n}\n`;
}

export function examplePath(name: string): URL {
  return new URL(`../../examples/${name}`, import.meta.url);
}
