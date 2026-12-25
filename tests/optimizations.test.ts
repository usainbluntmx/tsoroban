import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { contract } from "./helpers.js";

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

describe("emit optimizations: parentheses", () => {
  it("keeps only the parentheses the operators need", () => {
    const rust = emitSource(
      contract(`
  math(a: u32, b: u32, c: u32): u32 {
    return (a + b) * c + a * b - (a - b);
  }
`),
    );
    assert.match(rust, /return \(a \+ b\) \* c \+ a \* b - \(a - b\);/);
  });

  it("drops the parentheses around if/while conditions and unary minus literals", () => {
    const rust = emitSource(
      contract(`
  spin(a: u32): u32 {
    let x: u32 = a;
    if (!(x == 0)) {
      while (x > 0) {
        x = x - 1;
      }
    }
    const neg: i64 = -5n;
    return x + a;
  }
`),
    );
    assert.match(rust, /if !\(x == 0\) \{/);
    assert.match(rust, /while x > 0 \{/);
    assert.match(rust, /x = x - 1;/);
    assert.match(rust, /let neg: i64 = -5;/);
    assert.match(rust, /return x \+ a;/);
    assert.doesNotMatch(rust, /if \(x|while \(x|return \(x/);
  });

  it("keeps operator grouping when right operands share precedence", () => {
    const rust = emitSource(contract(`\n  sub(a: u32, b: u32, c: u32): u32 { return a - (b - c); }\n`));
    assert.match(rust, /return a - \(b - c\);/);
    const and = emitSource(contract(`\n  both(a: u32, b: u32, c: u32): bool { return a == b && b == c; }\n`));
    assert.match(and, /return a == b && b == c;/);
  });
});

describe("emit optimizations: storage blocks and receivers", () => {
  it("does not wrap block expressions in parentheses, only where they are receivers", () => {
    const rust = emitSource(
      contract(`
  @persistent m: Map<Address, i128>;
  get(owner: Address): i128 {
    const cur: i128 = this.m.get(owner) ?? 0n;
    return cur + (this.m.get(owner) ?? 0n);
  }
`),
    );
    assert.match(rust, /let cur: i128 = \{ let __k = DataKey::M\(owner\.clone\(\)\);/);
    assert.match(rust, /return cur \+ \(\{ let __k = DataKey::M\(owner\);/);
    assert.doesNotMatch(rust, /\(\{ let __k = DataKey::M\(owner\.clone\(\)\);/);
  });

  it("borrows the receiver of Vec methods and iterates without clones", () => {
    const rust = emitSource(
      contract(
        `
  total(values: Vec<u32>): u32 {
    let sum: u32 = 0;
    for (const v of values) {
      sum = sum + v;
    }
    return sum + values.len();
  }
`,
      ),
    );
    assert.match(rust, /for v in values\.iter\(\) \{/);
    assert.match(rust, /return sum \+ values\.len\(\);/);
    assert.doesNotMatch(rust, /values\.clone\(\)|\(values\)/);
  });
});

describe("emit optimizations: borrows instead of clones", () => {
  it("borrows for requireAuth, client arguments, Map values and state assignments", () => {
    const rust = emitSource(
      `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
}
@contract
export class C {
  @instance owner: Address;
  @instance token: Address;
  @persistent shares: Map<Address, i128>;

  @constructor
  init(owner: Address, token: Address): void {
    this.owner = owner;
    this.token = token;
  }

  deposit(from: Address, amount: i128): void {
    from.requireAuth();
    const t: Token = clientAt(Token, this.token);
    t.transfer(from, contractAddress(), amount);
    const cur: i128 = this.shares.get(from) ?? 0n;
    this.shares.set(from, cur + amount);
    this.owner = from;
  }
}
`,
    );
    assert.match(rust, /from\.require_auth\(\);/);
    assert.match(rust, /t\.transfer\(&from, &env\.current_contract_address\(\), &amount\);/);
    assert.match(rust, /set\(&__k, &\(cur \+ amount\)\)/);
    assert.match(rust, /instance\(\)\.set\(&DataKey::Owner, &from\);/);
    assert.doesNotMatch(rust, /from\.clone\(\)\.require_auth|&from\.clone|Owner, &from\.clone/);
    assert.match(rust, /DataKey::Shares\(from\.clone\(\)\)/); // keys are moved by value
  });

  it("clones only non-Copy struct fields and borrows the base", () => {
    const rust = emitSource(
      contract(
        `
  read(p: P): string {
    return p.text;
  }
  score(p: P): u32 {
    return p.score;
  }
`,
        "interface P { text: string; score: u32 }\n",
      ),
    );
    assert.match(rust, /return p\.text\.clone\(\);/);
    assert.match(rust, /return p\.score;/);
    assert.doesNotMatch(rust, /p\.clone\(\)|\(p\)\.|score\.clone/);
  });

  it("treats Symbol as non-Copy (it is Clone in soroban-sdk)", () => {
    const rust = emitSource(
      contract(`
  two(sym: Symbol): bool {
    if (sym == "a") {
      return true;
    }
    return sym == "b";
  }
`),
    );
    assert.match(rust, /if sym\.clone\(\) == soroban_sdk::Symbol::new\(&env, "a"\) \{/);
    assert.match(rust, /return sym == soroban_sdk::Symbol::new\(&env, "b"\);/);
    assert.doesNotMatch(rust, /sym\.clone\(\)\.clone\(\)/);
  });
});

describe("emit optimizations: loop labels and crate attributes", () => {
  it("emits labels only for loops that break or continue on the loop itself", () => {
    const rust = emitSource(
      contract(`
  plain(values: Vec<u32>): u32 {
    let total: u32 = 0;
    for (const v of values) {
      total = total + v;
    }
    return total;
  }

  breaking(values: Vec<u32>): u32 {
    let total: u32 = 0;
    for (const v of values) {
      if (v == 0) {
        break;
      }
      total = total + v;
    }
    return total;
  }

  counted(): u32 {
    let i: u32 = 0;
    let total: u32 = 0;
    for (let j: u32 = 0; j < 3; j = j + 1) {
      total = total + 1;
    }
    while (i < 3) {
      i = i + 1;
    }
    return total + i;
  }
`),
    );
    assert.match(rust, /for v in values\.iter\(\) \{/);
    assert.match(rust, /'tsoroban_for_1: for v in values\.iter\(\) \{/);
    assert.match(rust, /break 'tsoroban_for_1;/);
    assert.equal(rust.match(/'tsoroban_step_/g), null);
    assert.equal(rust.match(/'tsoroban_for_/g)?.length, 2);
    assert.match(rust, /loop \{\n\s+if !\(j < 3\) \{\n\s+break;/);
    assert.match(rust, /while i < 3 \{/);
  });

  it("documents the crate-level allows for TypeScript naming and locals", () => {
    const rust = emitSource(contract(`\n  get(): u32 { return 1; }\n`));
    assert.match(rust, /#!\[no_std\]\n\/\/ Identifiers keep the TypeScript names/);
    assert.match(rust, /#!\[allow\(non_snake_case\)\]/);
    assert.match(rust, /#!\[allow\(unused_assignments\)\]/);
    assert.match(rust, /#!\[allow\(unused_variables\)\]/);
  });

  it("wraps unwrapCall in parentheses when it is an operand", () => {
    const source = `@client
export interface Token {
  balance(owner: Address): i128;
}
@error
export enum Error { Failed = 1 }
@contract
export class C {
  peek(token: Address, owner: Address): i128 {
    const c: Token = clientAt(Token, token);
    const res: Result<i128> = tryCall(c.balance(owner));
    return unwrapCall(res, Error.Failed) + 1n;
  }
}
`;
    const rust = emitSource(source);
    assert.match(
      rust,
      /return Ok\(\(match res \{ Ok\(value\) => value, Err\(_\) => return Err\(ContractError::Failed\) \}\) \+ 1\);/,
    );
  });
});
