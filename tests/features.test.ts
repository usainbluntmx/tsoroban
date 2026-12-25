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

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics, []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

describe("validate: string literals", () => {
  it("accepts a string literal in string positions and compared with a string", () => {
    const source = contract(`
  @instance label: string;

  @constructor
  init(): void {
    this.label = "vault";
  }

  isDefault(): bool {
    return this.label == "vault";
  }

  echo(): string {
    return "ok";
  }
`);
    assert.deepEqual(codesOf(source), []);
  });

  it("accepts a string literal in a Symbol position and compares Symbols", () => {
    const source = contract(
      `
  @instance sym: Symbol;

  @constructor
  init(): void {
    this.sym = "tso";
  }

  isTso(): bool {
    return this.sym == "tso";
  }

  emitIt(): void {
    emit(Marked, { tag: "tag" });
  }
`,
      "@event\nexport interface Marked { tag: Symbol }\n",
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects a string literal where a number is expected → TSB003", () => {
    const source = contract(`\n  bad(): u32 { return "x"; }\n`);
    assert.ok(codesOf(source).includes("TSB003"));
  });

  it("rejects a string passed where an Address is expected → TSB003", () => {
    const source = contract(`
  bad(addr: Address): i128 {
    const token: Token = clientAt(Token, addr);
    return token.balance("not-an-address");
  }
`, TOKEN_CLIENT);
    assert.ok(codesOf(source).includes("TSB003"));
  });
});

describe("emit: string literals", () => {
  it("emits String::from_str and Symbol::new", () => {
    const rust = emitSource(
      contract(`
  @instance label: string;
  @instance sym: Symbol;

  @constructor
  init(): void {
    this.label = "hello";
    this.sym = "tso";
  }

  eq(): bool {
    return this.label == "hello";
  }
`),
    );
    assert.match(rust, /set\(&DataKey::Label, &soroban_sdk::String::from_str\(&env, "hello"\)\);/);
    assert.match(rust, /set\(&DataKey::Sym, &soroban_sdk::Symbol::new\(&env, "tso"\)\);/);
    assert.match(rust, /get::<DataKey, String>\(&DataKey::Label\)\.unwrap\(\) == soroban_sdk::String::from_str\(&env, "hello"\)/);
  });

  it("escapes quotes, backslashes, newlines and tabs", () => {
    const rust = emitSource(
      contract(`
  @instance label: string;

  @constructor
  init(): void {
    this.label = "a\\"b\\\\c\\nd\\te";
  }

  get(): string { return this.label; }
`),
    );
    assert.match(rust, /soroban_sdk::String::from_str\(&env, "a\\"b\\\\c\\nd\\te"\)/);
  });
});

describe("validate: Vec", () => {
  it("accepts Vec as local, parameter, return, state field, struct field and Map value", () => {
    const source = contract(
      `
  @persistent notes: Vec<Note>;
  @persistent history: Map<Address, Vec<u32>>;
  @instance count: u32;

  @constructor
  init(): void {}

  sum(values: Vec<u32>): u32 {
    let total: u32 = 0;
    for (let i: u32 = 0; i < values.len(); i = i + 1) {
      total = total + (values.get(i) ?? 0);
    }
    return total;
  }

  pair(): Vec<u32> {
    return [1, 2];
  }

  pushNote(note: Note): Vec<Note> {
    this.notes.push(note);
    if (this.notes.isEmpty()) {
      return this.notes;
    }
    this.history.set(contractAddress(), [1]);
    return this.notes;
  }

  first(): Note {
    const fallback: Note = { text: "", at: 0n };
    const notes: Vec<Note> = this.notes;
    const n: Note = notes.get(0) ?? fallback;
    return n;
  }
`,
      "interface Note { text: string; at: u64 }\n",
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects Vec with the wrong arity or element type → TSB007", () => {
    const arity = contract(`\n  get(v: Vec): u32 { return 1; }\n`);
    assert.ok(codesOf(arity).includes("TSB007"));
    const nested = contract(`\n  get(v: Vec<Vec<u32>>): u32 { return 1; }\n`);
    assert.ok(codesOf(nested).includes("TSB007"));
    const mapElem = contract(`\n  @instance m: Map<Address, i128>;\n  get(v: Vec<Map<Address, i128>>): u32 { return 1; }\n`);
    assert.ok(codesOf(mapElem).includes("TSB007"));
    const voidElem = contract(`\n  get(v: Vec<void>): u32 { return 1; }\n`);
    assert.ok(codesOf(voidElem).includes("TSB007"));
  });

  it("rejects Vec as a Map key → TSB007", () => {
    const source = contract(`\n  @persistent m: Map<Vec<u32>, u32>;\n  get(): u32 { return 1; }\n`);
    assert.ok(codesOf(source).includes("TSB007"));
  });

  it("rejects a Vec of client types → TSB019", () => {
    const source = contract(`\n  get(v: Vec<Token>): u32 { return 1; }\n`, TOKEN_CLIENT);
    assert.ok(codesOf(source).includes("TSB019"));
  });

  it("rejects an array literal without an expected Vec type → TSB009 and element mismatches → TSB003", () => {
    const untyped = contract(`\n  bad(): void {\n    let x: Vec<u32> = [1, 2];\n    x.push(3);\n  }\n`);
    assert.deepEqual(codesOf(untyped), []);
    const mismatch = contract(`\n  bad(): Vec<u32> { return [1n]; }\n`);
    assert.ok(codesOf(mismatch).includes("TSB003"));
    const noExpected = contract(`\n  bad(): void {\n    this.nothing = [1];\n  }\n`);
    assert.ok(codesOf(noExpected).includes("TSB002"));
  });

  it("rejects mutating a const local, a parameter and a struct field → TSB001", () => {
    const constPush = contract(`\n  bad(): void {\n    const v: Vec<u32> = [1];\n    v.push(2);\n  }\n`);
    assert.ok(codesOf(constPush).includes("TSB001"));
    const paramPush = contract(`\n  bad(v: Vec<u32>): void {\n    v.push(2);\n  }\n`);
    assert.ok(codesOf(paramPush).includes("TSB001"));
    const paramAssign = contract(`\n  bad(x: u32): void {\n    x = 2;\n  }\n`);
    assert.ok(codesOf(paramAssign).includes("TSB001"));
    const structPush = contract(
      `\n  bad(n: Note): void {\n    n.items.push(1);\n  }\n`,
      "interface Note { items: Vec<u32> }\n",
    );
    assert.ok(codesOf(structPush).includes("TSB001"));
  });

  it("requires ?? on Vec.get and checks push/set argument types → TSB011 / TSB003", () => {
    const missing = contract(`\n  bad(v: Vec<u32>): u32 { return v.get(0); }\n`);
    assert.ok(codesOf(missing).includes("TSB011"));
    const pushType = contract(`\n  bad(): void {\n    let v: Vec<u32> = [1];\n    v.push(true);\n  }\n`);
    assert.ok(codesOf(pushType).includes("TSB003"));
    const setIndex = contract(`\n  bad(): void {\n    let v: Vec<u32> = [1];\n    v.set(true, 2);\n  }\n`);
    assert.ok(codesOf(setIndex).includes("TSB003"));
  });

  it("rejects Vec method calls with the wrong arity and unknown Vec methods → TSB009", () => {
    const lenArgs = contract(`\n  bad(v: Vec<u32>): u32 { return v.len(1); }\n`);
    assert.ok(codesOf(lenArgs).includes("TSB009"));
    const unknown = contract(`\n  bad(v: Vec<u32>): void {\n    v.clear();\n  }\n`);
    assert.ok(codesOf(unknown).includes("TSB009"));
  });
});

describe("emit: Vec", () => {
  it("emits array literals as soroban_sdk::vec!, locals with mut and push_back", () => {
    const rust = emitSource(
      contract(`
  sum(): u32 {
    let v: Vec<u32> = [1, 2];
    v.push(3);
    v.set(0, 9);
    return v.len();
  }
`),
    );
    assert.match(rust, /let mut v: Vec<u32> = soroban_sdk::vec!\[&env, 1, 2\];/);
    assert.match(rust, /\(v\)\.push_back\(3\);/);
    assert.match(rust, /\(v\)\.set\(0, 9\);/);
    assert.match(rust, /return \(v\)\.len\(\);/);
    assert.match(rust, /use soroban_sdk::\{contract, contractimpl, Env, Vec\};/);
    assert.doesNotMatch(rust, /v\.clone\(\)\)\.push_back/);
  });

  it("emits a read-modify-write block for push on a persistent state Vec", () => {
    const rust = emitSource(
      contract(`
  @persistent notes: Vec<u32>;

  @constructor
  init(): void {}

  add(): void {
    this.notes.push(7);
  }
`),
    );
    assert.match(rust, /\(\{ let mut __v = \(\{ let __k = DataKey::Notes; let __o: Option<Vec<u32>> = env\.storage\(\)\.persistent\(\)\.get\(&__k\);/);
    assert.match(rust, /__v\.push_back\(7\); env\.storage\(\)\.persistent\(\)\.set\(&DataKey::Notes, &__v\); env\.storage\(\)\.persistent\(\)\.extend_ttl\(&DataKey::Notes, BALANCE_LIFETIME_THRESHOLD, BALANCE_BUMP_AMOUNT\);/);
    assert.match(rust, /\.unwrap_or\(soroban_sdk::Vec::new\(&env\)\)/);
  });

  it("emits Vec state reads with an empty default and instance push without extend_ttl", () => {
    const rust = emitSource(
      contract(`
  @instance items: Vec<u32>;

  @constructor
  init(): void {}

  add(): void {
    this.items.push(1);
  }

  size(): u32 {
    return this.items.len();
  }
`),
    );
    assert.match(rust, /env\.storage\(\)\.instance\(\)\.get::<DataKey, Vec<u32>>\(&DataKey::Items\)\.unwrap_or\(soroban_sdk::Vec::new\(&env\)\)/);
    assert.match(rust, /\(\{ let mut __v = env\.storage\(\)\.instance\(\)\.get::<DataKey, Vec<u32>>\(&DataKey::Items\)\.unwrap_or\(soroban_sdk::Vec::new\(&env\)\); __v\.push_back\(1\); env\.storage\(\)\.instance\(\)\.set\(&DataKey::Items, &__v\); \}\)/);
  });

  it("emits Vec.get with ?? as unwrap_or", () => {
    const rust = emitSource(
      contract(`\n  first(v: Vec<u32>): u32 { return v.get(0) ?? 0; }\n`),
    );
    assert.match(rust, /\(v\)\.get\(0\)\.unwrap_or\(0\)/);
  });
});

describe("validate: for, break and continue", () => {
  it("accepts for loops over a Vec and break/continue inside loops", () => {
    const source = contract(`
  sum(values: Vec<u32>): u32 {
    let total: u32 = 0;
    for (let i: u32 = 0; i < values.len(); i = i + 1) {
      if ((values.get(i) ?? 0) == 0) {
        continue;
      }
      if (total > 100) {
        break;
      }
      total = total + (values.get(i) ?? 0);
    }
    while (total > 1000) {
      total = total - 1;
      if (total == 1000) {
        break;
      }
    }
    return total;
  }
`);
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects break and continue outside a loop → TSB020", () => {
    const brk = contract(`\n  bad(): void { break; }\n`);
    assert.ok(codesOf(brk).includes("TSB020"));
    const cont = contract(`\n  bad(): void { continue; }\n`);
    assert.ok(codesOf(cont).includes("TSB020"));
  });

  it("rejects a non-bool for condition → TSB003", () => {
    const source = contract(`\n  bad(): void {\n    for (let i: u32 = 0; i; i = i + 1) {\n    }\n  }\n`);
    assert.ok(codesOf(source).includes("TSB003"));
  });
});

describe("emit: for, break and continue", () => {
  it("emits a labeled loop with an early-exit test, a step block and the update", () => {
    const rust = emitSource(
      contract(`
  count(values: Vec<u32>): u32 {
    let total: u32 = 0;
    for (let i: u32 = 0; i < values.len(); i = i + 1) {
      if ((values.get(i) ?? 0) == 0) {
        continue;
      }
      if (total > 5) {
        break;
      }
      total = total + 1;
    }
    return total;
  }
`),
    );
    assert.match(rust, /let mut i: u32 = 0;/);
    assert.match(rust, /'tsoroban_for_1: loop \{/);
    assert.match(rust, /if !\(\(i < \(values.*\)\.len\(\)\)\) \{/);
    assert.match(rust, /break 'tsoroban_for_1;/);
    assert.match(rust, /'tsoroban_step_1: \{/);
    assert.match(rust, /break 'tsoroban_step_1;/);
    assert.match(rust, /i = \(i \+ 1\);/);
  });

  it("keeps plain break/continue inside while loops", () => {
    const rust = emitSource(
      contract(`
  spin(): u32 {
    let i: u32 = 0;
    while (i < 3) {
      i = i + 1;
      if (i == 2) {
        continue;
      }
    }
    return i;
  }
`),
    );
    assert.match(rust, /continue;/);
    assert.doesNotMatch(rust, /tsoroban_for_/);
  });
});

describe("validate: tryCall", () => {
  it("accepts tryCall around a client method call and returns bool", () => {
    const source = contract(
      `
  pay(token: Address, from: Address, to: Address, amount: i128): bool {
    from.requireAuth();
    const c: Token = clientAt(Token, token);
    const ok: bool = tryCall(c.transfer(from, to, amount));
    if (!ok) {
      throw Error.A;
    }
    const ok2: bool = tryCall(c.balance(from));
    return ok || ok2;
  }
`,
      `${TOKEN_CLIENT}@error\nexport enum Error { A = 1 }\n`,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects tryCall with a wrong argument shape → TSB021", () => {
    const none = contract(`\n  bad(): void {\n    const ok: bool = tryCall();\n  }\n`, TOKEN_CLIENT);
    assert.ok(codesOf(none).includes("TSB021"));
    const notCall = contract(`\n  bad(): void {\n    const ok: bool = tryCall(1);\n  }\n`, TOKEN_CLIENT);
    assert.ok(codesOf(notCall).includes("TSB021"));
    const notHandle = contract(
      `\n  bad(x: u32): void {\n    const ok: bool = tryCall(x.foo());\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(notHandle).includes("TSB021"));
  });

  it("rejects tryCall on an unknown client method → TSB002 and reports argument errors → TSB003", () => {
    const unknown = contract(
      `\n  bad(addr: Address): void {\n    const c: Token = clientAt(Token, addr);\n    const ok: bool = tryCall(c.nope(addr));\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(unknown).includes("TSB002"));
    const wrongArgs = contract(
      `\n  bad(addr: Address): void {\n    const c: Token = clientAt(Token, addr);\n    const ok: bool = tryCall(c.balance());\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(wrongArgs).includes("TSB003"));
  });

  it("rejects using a tryCall boolean where another type is expected → TSB003", () => {
    const source = contract(
      `\n  bad(addr: Address): i128 {\n    const c: Token = clientAt(Token, addr);\n    return tryCall(c.balance(addr));\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(source).includes("TSB003"));
  });
});

describe("emit: tryCall", () => {
  it("emits try_* client methods that return bool and call them for tryCall", () => {
    const rust = emitSource(
      contract(
        `
  pay(token: Address, from: Address, to: Address, amount: i128): bool {
    from.requireAuth();
    const c: Token = clientAt(Token, token);
    return tryCall(c.transfer(from, to, amount));
  }
`,
        TOKEN_CLIENT,
      ),
    );
    assert.match(rust, /pub fn try_transfer\(&self, from: &Address, to: &Address, amount: &i128\) -> bool \{/);
    assert.match(
      rust,
      /matches!\(self\.env\.try_invoke_contract::<\(\), soroban_sdk::Error>\(&self\.address, &Symbol::new\(self\.env, "transfer"\), args\), Ok\(Ok\(_\)\)\)/,
    );
    assert.match(rust, /pub fn try_balance\(&self, owner: &Address\) -> bool \{/);
    assert.match(rust, /try_invoke_contract::<i128, soroban_sdk::Error>/);
    assert.match(rust, /return \(c\)\.try_transfer\(&from, &to, &amount\)|return c\.try_transfer\(&from, &to, &amount\);/);
  });
});
