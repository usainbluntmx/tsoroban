import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";

const PRELUDE = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
}
@error
export enum Error { Low = 1, Bad = 2, No = 3 }
interface St { amt: i128; since: u32 }
`;

const STATE = `
  @instance tk: Address;
  @instance owner: Address;
  @instance pend: Address;
  @persistent bal: Map<Address, i128>;
  @persistent st: Map<Address, St>;
  @constructor init(tk: Address, owner: Address): void {
    this.tk = tk;
    this.owner = owner;
    this.pend = owner;
  }
`;

function contractWith(body: string): string {
  return `${PRELUDE}\n@contract\nexport class C {\n${STATE}\n${body}\n}\n`;
}

function diagnosticsOf(source: string): { code: string; severity: string; message: string; line: number }[] {
  return checkSource(source, "k.ts").diagnostics.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
    line: d.line,
  }));
}

function warningCodes(source: string): string[] {
  return diagnosticsOf(source)
    .filter((d) => d.severity === "warning")
    .map((d) => d.code);
}

// K1: a Map<Address, Struct> with an i128/u128 field is a balance per amount field.
const STRUCT_OK = `f(who: Address, x: i128): void {
    who.requireAuth();
    const s: St = this.st.get(who) ?? { amt: 0n, since: 0 };
    if (s.amt < x) throw Error.Low;
    this.st.set(who, { amt: s.amt - x, since: s.since });
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`;

const STRUCT_WARN = {
  "has-on-struct-map": `f(who: Address): void {
    who.requireAuth();
    if (!this.st.has(who)) throw Error.Low;
    tokenTransfer(this.tk, contractAddress(), who, 100n);
  }`,
  "struct-withdraw-without-debit": `f(who: Address, x: i128): void {
    who.requireAuth();
    const s: St = this.st.get(who) ?? { amt: 0n, since: 0 };
    if (s.amt < x) throw Error.Low;
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "struct-debit-wrong-key": `f(who: Address, k: Address, x: i128): void {
    who.requireAuth();
    const s: St = this.st.get(who) ?? { amt: 0n, since: 0 };
    if (s.amt < x) throw Error.Low;
    this.st.set(k, { amt: s.amt - x, since: s.since });
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "struct-credit": `f(who: Address, x: i128): void {
    who.requireAuth();
    const s: St = this.st.get(who) ?? { amt: 0n, since: 0 };
    if (s.amt < x) throw Error.Low;
    this.st.set(who, { amt: s.amt + x, since: s.since });
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "struct-compares-date": `f(who: Address, x: i128): void {
    who.requireAuth();
    const s: St = this.st.get(who) ?? { amt: 0n, since: 0 };
    if (s.since < 1) throw Error.Low;
    this.st.set(who, { amt: s.amt - x, since: s.since });
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
};

describe("K1: balances stored inside a struct", () => {
  it("accepts the usual staking withdrawal", () => {
    assert.deepEqual(warningCodes(contractWith(STRUCT_OK)), []);
  });

  for (const [name, body] of Object.entries(STRUCT_WARN)) {
    it(`warns TSB103 for ${name}`, () => {
      assert.deepEqual(warningCodes(contractWith(body)), ["TSB103"], name);
    });
  }
});

describe("K2: two-step owner transfer", () => {
  const ownerChange = (propose: string) => `@contract
export class C {
  @instance tk: Address;
  @instance owner: Address;
  @instance pend: Address;
  @constructor init(tk: Address, owner: Address): void {
    this.tk = tk;
    this.owner = owner;
    this.pend = owner;
  }
  ${propose}
  @public
  a(): void {
    this.pend.requireAuth();
    this.owner = this.pend;
  }
  @public
  f(who: Address): void {
    this.owner.requireAuth();
    tokenTransfer(this.tk, contractAddress(), who, 100n);
  }
}
`;

  it("warns on whoever can write the pending field", () => {
    const source = ownerChange(`@public
  g(o: Address): void {
    o.requireAuth();
    this.pend = o;
  }`);
    const warnings = diagnosticsOf(source).filter((d) => d.severity === "warning");
    assert.deepEqual(warnings.map((d) => d.code), ["TSB101"]);
    assert.match(warnings[0]?.message ?? "", /'g' lets any caller overwrite 'this\.pend', and 'f' pays/);
  });

  it("stays clean when the current owner proposes the change", () => {
    const source = ownerChange(`@public
  g(o: Address): void {
    this.owner.requireAuth();
    this.pend = o;
  }`);
    assert.deepEqual(warningCodes(source), []);
  });
});

describe("K3: a balance plus something is a credit, also through a local", () => {
  it("warns TSB103 when the new balance is stored in a variable first", () => {
    const body = `f(who: Address, x: i128): void {
      who.requireAuth();
      const b: i128 = this.bal.get(who) ?? 0n;
      if (b < x) throw Error.Low;
      const nb: i128 = b + x;
      this.bal.set(who, nb);
      tokenTransfer(this.tk, contractAddress(), who, x);
    }`;
    assert.deepEqual(warningCodes(contractWith(body)), ["TSB103"]);
  });

  it("still accepts a plain remainder stored in a local", () => {
    const body = `f(who: Address, x: i128): void {
      who.requireAuth();
      const b: i128 = this.bal.get(who) ?? 0n;
      if (b < x) throw Error.Low;
      const nb: i128 = b - x;
      this.bal.set(who, nb);
      tokenTransfer(this.tk, contractAddress(), who, x);
    }`;
    assert.deepEqual(warningCodes(contractWith(body)), []);
  });
});

describe("K5: messages, @allow placement and docs", () => {
  const drain = `@public
  drain(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`;

  it("puts the balance check first in the TSB103 message", () => {
    const message = diagnosticsOf(contractWith(drain)).find((d) => d.code === "TSB103")?.message ?? "";
    assert.ok(message.indexOf("check and debit the balance") < message.indexOf("this.owner"));
  });

  it("reports an @allow between the decorator and the method, or above the class", () => {
    const between = `${PRELUDE}\n@contract\nexport class C {\n${STATE}\n  @public\n  // @allow TSB103: x\n  drain(to: Address, x: i128): void {\n    to.requireAuth();\n    tokenTransfer(this.tk, contractAddress(), to, x);\n  }\n}\n`;
    const above = `${PRELUDE}\n// @allow TSB103: x\n@contract\nexport class C {\n${STATE}\n${drain}\n}\n`;
    for (const source of [between, above]) {
      const codes = warningCodes(source);
      assert.ok(codes.includes("TSB102"), codes.join(", "));
      assert.ok(codes.includes("TSB103"), codes.join(", "));
    }
  });

  it("emits a single TSB101 for an open setOwner without @public", () => {
    const source = `${PRELUDE}\n@contract\nexport class C {\n${STATE}\n  g(o: Address): void {\n    o.requireAuth();\n    this.owner = o;\n  }\n  @public\n  f(who: Address): void {\n    this.owner.requireAuth();\n    tokenTransfer(this.tk, contractAddress(), who, 100n);\n  }\n}\n`;
    const warnings = diagnosticsOf(source).filter((d) => d.severity === "warning");
    assert.deepEqual(warnings.map((d) => d.code), ["TSB101"]);
    assert.match(warnings[0]?.message ?? "", /lets any caller overwrite/);
  });

  it("docs/security.md no longer promises Map whitelist coverage for TSB101", () => {
    const docs = readFileSync(new URL("../../docs/security.md", import.meta.url), "utf8");
    assert.doesNotMatch(docs, /\(or the `Map` whitelist field\)/);
  });
});
