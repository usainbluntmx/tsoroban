import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { codesOf, contract } from "./helpers.js";

const TOKEN_CLIENT = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  balance(owner: Address): i128;
}
`;

const ERROR = `@error
export enum Error { Failed = 1, Other = 2 }
`;

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

describe("validate: for...of", () => {
  it("accepts for...of over Vec parameters, locals and state fields, with break and continue", () => {
    const source = contract(
      `
  @persistent scores: Vec<u32>;

  @constructor
  init(): void {}

  sum(values: Vec<u32>): u32 {
    let total: u32 = 0;
    for (const v of values) {
      if (v == 0) {
        continue;
      }
      if (total > 100) {
        break;
      }
      total = total + v;
    }
    return total;
  }

  bump(values: Vec<u32>): u32 {
    let total: u32 = 0;
    for (let v of values) {
      v = v + 1;
      total = total + v;
    }
    return total;
  }

  localSum(): u32 {
    const marks: Vec<u32> = [1, 2, 3];
    let total: u32 = 0;
    for (const mark of marks) {
      for (const inner of marks) {
        total = total + inner;
      }
      total = total + mark;
    }
    return total;
  }

  stored(): u32 {
    let total: u32 = 0;
    for (const score of this.scores) {
      total = total + score;
    }
    return total;
  }
`,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("iterates struct and string elements", () => {
    const source = contract(
      `
  score(values: Vec<Note>): u32 {
    let total: u32 = 0;
    for (const note of values) {
      total = total + note.points;
    }
    return total;
  }

  countLong(tags: Vec<string>): u32 {
    let hits: u32 = 0;
    for (const tag of tags) {
      if (tag == "long" || tag == "longer") {
        hits = hits + 1;
      }
    }
    return hits;
  }
`,
      "interface Note { points: u32; text: string }\n",
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects non-Vec iterables, shadowing bindings and const reassignment → TSB003 / TSB015 / TSB001", () => {
    const notVec = contract(`\n  bad(label: string): u32 {\n    let n: u32 = 0;\n    for (const c of label) {\n      n = n + 1;\n    }\n    return n;\n  }\n`);
    assert.ok(codesOf(notVec).includes("TSB003"));
    const mapIter = contract(
      `\n  @persistent m: Map<u32, u32>;\n  bad(): u32 {\n    let n: u32 = 0;\n    for (const v of this.m) {\n      n = n + v;\n    }\n    return n;\n  }\n`,
    );
    assert.ok(codesOf(mapIter).includes("TSB009"));
    const shadow = contract(`\n  bad(values: Vec<u32>, v: u32): u32 {\n    for (const v of values) {\n      return v;\n    }\n    return 0;\n  }\n`);
    assert.ok(codesOf(shadow).includes("TSB015"));
    const constAssign = contract(`\n  bad(values: Vec<u32>): u32 {\n    for (const v of values) {\n      v = 1;\n    }\n    return 0;\n  }\n`);
    assert.ok(codesOf(constAssign).includes("TSB001"));
    const leak = contract(`\n  bad(values: Vec<u32>): u32 {\n    for (const v of values) {\n      v = 1;\n    }\n    return v;\n  }\n`);
    assert.ok(codesOf(leak).includes("TSB002"));
  });

  it("rejects malformed for...of syntax → TSB001", () => {
    const annotated = contract(`\n  bad(values: Vec<u32>): void {\n    for (const v: u32 of values) {\n    }\n  }\n`);
    assert.ok(codesOf(annotated).includes("TSB001"));
    const noBlock = contract(`\n  bad(values: Vec<u32>): void {\n    for (const v of values) return;\n  }\n`);
    assert.ok(codesOf(noBlock).includes("TSB001"));
    const destructure = contract(
      `\n  bad(values: Vec<Note>): void {\n    for (const { points } of values) {\n    }\n  }\n`,
      "interface Note { points: u32 }\n",
    );
    assert.ok(codesOf(destructure).includes("TSB001"));
  });
});

describe("emit: for...of", () => {
  it("emits for loops over .iter(), mut for reassigned let bindings and plain continue", () => {
    const rust = emitSource(
      contract(`
  sum(values: Vec<u32>): u32 {
    let total: u32 = 0;
    for (const v of values) {
      if (v == 0) {
        continue;
      }
      total = total + v;
    }
    return total;
  }

  bump(values: Vec<u32>): u32 {
    let total: u32 = 0;
    for (let v of values) {
      v = v + 1;
      total = total + v;
    }
    return total;
  }
`),
    );
    assert.match(rust, /for v in values\.iter\(\) \{/);
    assert.match(rust, /for mut v in values\.iter\(\) \{/);
    assert.match(rust, /continue;/);
    assert.doesNotMatch(rust, /for const|'tsoroban_for_1: for/);
  });

  it("clones non-Copy elements on reuse and reads state Vecs with an empty default", () => {
    const rust = emitSource(
      contract(
        `
  @persistent notes: Vec<Note>;

  @constructor
  init(): void {}

  describe(notes: Vec<Note>): string {
    let last: string = "";
    for (const note of notes) {
      if (note.body == "x") {
        last = note.body;
      }
    }
    return last;
  }

  stored(): u32 {
    let total: u32 = 0;
    for (const note of this.notes) {
      total = total + note.points;
    }
    return total;
  }
`,
        "interface Note { points: u32; body: string }\n",
      ),
    );
    assert.match(rust, /for note in notes\.iter\(\) \{/);
    assert.match(rust, /note\.body\.clone\(\)/);
    assert.match(rust, /total = total \+ note\.points;/);
    assert.doesNotMatch(rust, /note\.clone\(\)|note\.points\.clone\(\)/);
    assert.match(
      rust,
      /unwrap_or\(soroban_sdk::Vec::new\(&env\)\) \}\)\.iter\(\) \{/,
    );
  });
});

describe("validate: unwrapCall", () => {
  it("accepts unwrapCall for Result<T> and Result<void> and marks the method as returning Result", () => {
    const source = contract(
      `
  balanceOf(token: Address, owner: Address): i128 {
    const c: Token = clientAt(Token, token);
    const res: Result<i128> = tryCall(c.balance(owner));
    return unwrapCall(res, Error.Failed);
  }

  pay(token: Address, from: Address, to: Address, amount: i128): bool {
    from.requireAuth();
    const c: Token = clientAt(Token, token);
    const res: Result<void> = tryCall(c.transfer(from, to, amount));
    unwrapCall(res, Error.Other);
    return true;
  }
`,
      `${TOKEN_CLIENT}${ERROR}`,
    );
    assert.deepEqual(codesOf(source), []);
    const rust = emitSource(source);
    assert.match(rust, /pub fn balanceOf\(env: Env, token: Address, owner: Address\) -> Result<i128, ContractError>/);
    assert.match(rust, /return Ok\(match res \{ Ok\(value\) => value, Err\(_\) => return Err\(ContractError::Failed\) \}\);/);
    assert.match(rust, /pub fn pay\(env: Env, token: Address, from: Address, to: Address, amount: i128\) -> Result<bool, ContractError>/);
    assert.match(rust, /match res \{ Ok\(_\) => \(\), Err\(_\) => return Err\(ContractError::Other\) \};/);
  });

  it("rejects malformed unwrapCall calls → TSB024", () => {
    const arity = contract(
      `\n  bad(token: Address, owner: Address): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    return unwrapCall(res);\n  }\n`,
      `${TOKEN_CLIENT}${ERROR}`,
    );
    assert.ok(codesOf(arity).includes("TSB024"));
    const notResult = contract(
      `\n  bad(x: i128): i128 {\n    return unwrapCall(x, Error.Failed);\n  }\n`,
      ERROR,
    );
    assert.ok(codesOf(notResult).includes("TSB024"));
    const badSecond = contract(
      `\n  bad(token: Address, owner: Address): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    return unwrapCall(res, 1);\n  }\n`,
      `${TOKEN_CLIENT}${ERROR}`,
    );
    assert.ok(codesOf(badSecond).includes("TSB024"));
    const otherEnum = contract(
      `\n  bad(token: Address, owner: Address): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    return unwrapCall(res, Other.Failed);\n  }\n`,
      `${TOKEN_CLIENT}${ERROR}enum Other { Failed }\n`,
    );
    assert.ok(codesOf(otherEnum).includes("TSB024"));
  });

  it("requires an @error enum, a known variant, a matching T and no constructor → TSB006 / TSB003 / TSB013", () => {
    const noEnum = contract(
      `\n  bad(token: Address, owner: Address): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    return unwrapCall(res, Error.Failed);\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(noEnum).includes("TSB006"));
    const unknownVariant = contract(
      `\n  bad(token: Address, owner: Address): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    return unwrapCall(res, Error.Nope);\n  }\n`,
      `${TOKEN_CLIENT}${ERROR}`,
    );
    assert.ok(codesOf(unknownVariant).includes("TSB006"));
    const wrongT = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(from, to, amount));\n    return unwrapCall(res, Error.Failed);\n  }\n`,
      `${TOKEN_CLIENT}${ERROR}`,
    );
    assert.ok(codesOf(wrongT).includes("TSB003"));
    const inConstructor = contract(
      `
  @constructor
  init(token: Address): void {
    const c: Token = clientAt(Token, token);
    const res: Result<void> = tryCall(c.transfer(token, token, 1n));
    unwrapCall(res, Error.Failed);
  }
`,
      `${TOKEN_CLIENT}${ERROR}`,
    );
    assert.ok(codesOf(inConstructor).includes("TSB013"));
  });
});
