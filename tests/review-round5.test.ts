import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { contract, diagnosticsOf, examplePath } from "./helpers.js";

const COMMENT_INTERFACE = `@client
export interface Token {
  // NOTE: transfer is NOT @view, it moves funds
  transfer(from: Address, to: Address, amount: i128): void;
  balance(owner: Address): i128;
}
`;

describe("M1: the @view marker must start the comment and be on its own line", () => {
  it("does not treat a comment that merely mentions @view as a read marker", () => {
    const source = contract(
      `
  @instance token: Address;
  @view
  drain(to: Address, x: i128): void {
    const tk: Token = clientAt(Token, this.token);
    tk.transfer(contractAddress(), to, x);
  }
`,
      COMMENT_INTERFACE,
    );
    const diagnostics = diagnosticsOf(source);
    assert.ok(
      diagnostics.some((d) => d.code === "TSB028" && /not marked @view/.test(d.message)),
      diagnostics.map((d) => `${d.code}:${d.message}`).join("\n"),
    );
    const warning = diagnostics.find((d) => d.code === "TSB102");
    assert.ok(warning, "expected TSB102 for the ambiguous comment");
    assert.equal(warning?.severity, "warning");
    assert.match(warning?.message ?? "", /mentions @view in a comment that does not start with the marker/);
  });

  it("accepts only comments that begin with the marker on their own line", () => {
    const marked = contract(
      `
  @instance token: Address;
  @view
  bal(): i128 {
    const tk: Token = clientAt(Token, this.token);
    return tk.balance(contractAddress());
  }
`,
      `@client
export interface Token {
  // @view: read-only balance lookup
  balance(owner: Address): i128;
}
`,
    );
    assert.deepEqual(diagnosticsOf(marked), []);

    const docMarked = contract(
      `
  @instance token: Address;
  @view
  bal(): i128 {
    const tk: Token = clientAt(Token, this.token);
    return tk.balance(contractAddress());
  }
`,
      `@client
export interface Token {
  /** @view */
  balance(owner: Address): i128;
}
`,
    );
    assert.deepEqual(diagnosticsOf(docMarked), []);

    // A trailing comment after a previous member is not a leading own-line marker for the next.
    const trailing = contract(
      `
  @instance token: Address;
  @view
  forward(to: Address, x: i128): void {
    const tk: Token = clientAt(Token, this.token);
    tk.transfer(contractAddress(), to, x);
  }
`,
      `@client
export interface Token {
  balance(owner: Address): i128; // @view
  transfer(from: Address, to: Address, amount: i128): void;
}
`,
    );
    assert.ok(diagnosticsOf(trailing).some((d) => d.code === "TSB028" && /not marked @view/.test(d.message)));
  });
});

describe("M2: conservative unknown-origin warnings are documented", () => {
  it("documents the false positive and the workaround in security and language docs", () => {
    for (const file of ["docs/security.md", "docs/language.md"]) {
      const text = readFileSync(join(process.cwd(), file), "utf8");
      assert.match(text, /unknown origin/i);
      assert.match(text, /conservative/i);
    }
  });
});

describe("P2-5: negative auth tests follow every exit path, not only the first statement", () => {
  it("generates the test for auth in both branches and skips methods that throw before auth", () => {
    const bothBranches = `@contract
export class Gate {
  @instance owner: Address;
  @instance count: u32;

  @constructor
  init(owner: Address): void {
    this.owner = owner;
  }

  bump(who: Address, flag: bool): u32 {
    if (flag) {
      who.requireAuth();
    } else {
      who.requireAuth();
    }
    this.count = this.count + 1;
    return this.count;
  }

  guarded(x: i128): void {
    if (x <= 0n) throw Error.Bad;
    this.owner.requireAuth();
    this.count = this.count + 1;
  }
}

@error
export enum Error { Bad = 1 }
`;
    const outcome = checkSource(bothBranches, "gate.ts");
    assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
    assert.ok(outcome.ir);
    const tests = emitTests(outcome.ir);
    assert.match(tests, /fn bump_without_auth_is_rejected\(\)/);
    assert.doesNotMatch(tests, /guarded_without_auth_is_rejected/);
  });

  it("escrow still emits only the release rejection test (refund and fund throw before auth)", () => {
    const outcome = checkSource(readFileSync(examplePath("escrow/escrow.ts"), "utf8"), "escrow.ts");
    assert.ok(outcome.ir);
    const tests = emitTests(outcome.ir);
    assert.match(tests, /fn release_without_auth_is_rejected\(\)/);
    assert.doesNotMatch(tests, /refund_without_auth_is_rejected/);
    assert.doesNotMatch(tests, /fund_without_auth_is_rejected/);
  });
});
