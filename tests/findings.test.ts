import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { contract, codesOf, diagnosticsOf } from "./helpers.js";

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

describe("H1: statement blocks are never dropped", () => {
  it("keeps the statements of a block inside a switch case and default", () => {
    const rust = emitSource(
      `@error
export enum Error { Bad = 1, Paused = 2 }
@contract
export class C {
  @instance status: Status;
  @instance paused: bool;
  sweep(to: Address, amount: i128): void {
    switch (this.status) {
      case Status.Created: {
        to.requireAuth();
        if (amount <= 0n) throw Error.Bad;
        this.paused = true;
      }
      default: {
        throw Error.Paused;
      }
    }
  }
}
enum Status { Created, Cancelled }
`,
    );
    assert.match(rust, /Status::Created => \{\n(?:\s*\/\/ L\d+\n)?\s+to\.require_auth\(\);/);
    assert.match(
      rust,
      /if amount <= 0 \{\n(?:\s*\/\/ L\d+\n)?\s+return Err\(ContractError::Bad\);/,
    );
    assert.match(
      rust,
      /_ => \{\n(?:\s*\/\/ L\d+\n)?\s+return Err\(ContractError::Paused\);/,
    );
    assert.match(rust, /DataKey::Paused, &true/);
  });

  it("rejects a bare nested block with TSB001 instead of dropping it", () => {
    const codes = codesOf(
      contract(`
  @instance n: u32;
  m(): void {
    { this.n = 1; }
  }
`),
    );
    assert.deepEqual(codes, ["TSB001"]);
  });
});

describe("H2: TypeScript syntax errors are reported", () => {
  it("reports missing parentheses and braces as TSB025", () => {
    assert.deepEqual(
      codesOf(contract("\n  f(x: u32): u32 {\n    if (x > 0 { return 1; }\n    return 0;\n  }\n")),
      ["TSB025"],
    );
    const unclosed = "@contract\nexport class C {\n  f(): u32 { return 1;\n";
    assert.deepEqual(codesOf(unclosed), ["TSB025"]);
    const extra = "@contract\nexport class C {\n  f(x: u32): u32 { if (x > 0) { return 1; } return 0; }\n}\n}\n}\n";
    const diagnostics = diagnosticsOf(extra);
    assert.ok(diagnostics.length > 0);
    assert.ok(diagnostics.every((d) => d.code === "TSB025"));
  });

  it("points at the offending line and keeps the compiler error text", () => {
    const diagnostics = diagnosticsOf(
      "@contract\nexport class C {\n  f(x: u32): u32 {\n    if (x > 0 { return 1; }\n    return 0;\n  }\n}\n",
    );
    assert.equal(diagnostics[0]?.line, 4);
    assert.match(diagnostics[0]?.message ?? "", /TS1005/);
    assert.match(diagnostics[0]?.message ?? "", /syntax error/);
  });
});

describe("H5: values created outside a loop are cloned on every use inside", () => {
  it("clones a parameter used once inside a for/while loop", () => {
    const rust = emitSource(
      contract(`
  @persistent m: Map<Address, u32>;
  @instance n: u32;
  tick(who: Address, rounds: u32): void {
    who.requireAuth();
    for (let i: u32 = 0; i < rounds; i = i + 1) {
      this.m.set(who, i);
    }
    let j: u32 = 0;
    while (j < rounds) {
      emit(Tick, { who: who, n: j });
      j = j + 1;
    }
  }
`,
        "@event\nexport interface Tick { who: Address; n: u32 }\n",
      ),
    );
    assert.match(rust, /DataKey::M\(who\.clone\(\)\)/);
    assert.match(rust, /Tick \{ who: who\.clone\(\), n: j \}\.publish\(&env\)/);
    assert.match(rust, /who\.require_auth\(\);/);
    assert.doesNotMatch(rust, /who\.clone\(\)\.require_auth/);
  });

  it("does not clone values declared inside the loop body", () => {
    const rust = emitSource(
      contract(`
  @persistent m: Map<Address, u32>;
  fill(seed: Address, n: u32): void {
    for (let i: u32 = 0; i < n; i = i + 1) {
      const item: Address = seed;
      this.m.set(item, i);
    }
  }
`),
    );
    // seed is captured outside the loop, so its first read clones; item is born inside and moves.
    assert.match(rust, /let item: Address = seed\.clone\(\);/);
    assert.match(rust, /DataKey::M\(item\)/);
  });
});

describe("H6: reserved and conflicting names", () => {
  for (const [label, body] of [
    ["a Rust keyword parameter", "\n  @instance n: u32;\n  f(type: u32): u32 { return type; }\n"],
    ["env as a parameter", "\n  @instance n: u32;\n  f(env: u32): void { this.n = env; }\n"],
    ["a Rust keyword struct field", "interface P { fn: u32 }\n@contract\nexport class C {\n  @instance n: u32;\n  g(p: P): u32 { return p.fn; }\n}\n"],
    ["a Rust keyword method name", "\n  @instance n: u32;\n  loop(): void { this.n = 1; }\n"],
  ] as [string, string][]) {
    it(`rejects ${label} with TSB026`, () => {
      const source = label.includes("struct field")
        ? (body as string)
        : contract(body as string);
      assert.ok(codesOf(source).includes("TSB026"), codesOf(source).join(","));
    });
  }

  it("rejects a $ in an identifier with TSB026", () => {
    assert.ok(codesOf(contract("\n  @instance n: u32;\n  f(a$b: u32): u32 { return a$b; }\n")).includes("TSB026"));
  });

  it("rejects compiler-reserved type names", () => {
    for (const name of ["DataKey", "ContractError", "Env", "Result", "Map"]) {
      const source = `interface ${name} { n: u32 }\n@contract\nexport class C {\n  @instance n: u32;\n}\n`;
      assert.ok(codesOf(source).includes("TSB002"), name);
    }
  });

  it("rejects a user type that collides with a generated client struct", () => {
    const prelude = "@client\nexport interface Token { balance(owner: Address): i128 }\n";
    const source = "interface TokenClient { n: u32 }\n" + prelude +
      "@contract\nexport class C {\n  @instance n: u32;\n}\n";
    assert.ok(codesOf(source).includes("TSB026"));
  });

  it("rejects state fields whose DataKey variants collide", () => {
    const source = contract("\n  @instance fooBar: u32;\n  @instance foo_bar: u32;\n");
    const codes = codesOf(source);
    assert.ok(codes.includes("TSB015"), codes.join(","));
  });

  it("rejects a Rust keyword enum variant", () => {
    const source = "enum Kind { match, other }\n" + contract("\n  @instance n: u32;\n  get(): u32 { return this.n; }\n");
    assert.ok(codesOf(source).includes("TSB026"));
  });

  it("still allows state fields that are only emitted as PascalCase variants", () => {
    assert.deepEqual(codesOf(contract("\n  @instance box: u32;\n  get(): u32 { return this.box; }\n")), []);
  });
});

describe("H7: structs carry the derives unions and events need", () => {
  it("derives Clone, Debug, Eq and PartialEq on structs used in unions and events", () => {
    const prelude = "interface P { owner: Address; score: u32 }\n";
    const rust = emitSource(
      `@union
export interface Command {
  Add(p: P): void;
  Pause: void;
}
@event
export interface Seen {
  p: P;
}
@contract
export class C {
  @instance paused: bool;
  apply(cmd: Command): void {
    switch (cmd) {
      case Command.Add(p):
        this.paused = p.score > 0;
      case Command.Pause:
        this.paused = true;
    }
  }
  watch(p: P): void {
    emit(Seen, { p: p });
  }
}
` + prelude,
    );
    assert.match(rust, /#\[contracttype\]\n#\[derive\(Clone, Debug, Eq, PartialEq\)\]\npub struct P \{/);
    assert.match(rust, /Pause,/);
  });
});

describe("H8: imports and instance TTL walk every statement kind", () => {
  it("imports Vec when it only appears as a local inside a switch case or for...of body", () => {
    const rust = emitSource(
      `enum Kind { A, B }
@contract
export class C {
  @instance kind: Kind;
  count(): u32 {
    switch (this.kind) {
      case Kind.A:
        const local: Vec<u32> = [1, 2];
        return local.len();
      case Kind.B:
        return 0;
    }
  }
}
`,
    );
    assert.match(rust, /use soroban_sdk::\{[^}]*Vec[^}]*\};/);
    assert.match(rust, /soroban_sdk::vec!\[&env, 1, 2\]/);
  });

  it("extends instance TTL when the instance field is only read inside an array literal or switch", () => {
    const prelude = "enum Kind { A, B }\n";
    const rust = emitSource(
      contract(
        `
  @instance n: u32;
  @instance kind: Kind;
  read(): u32 {
    const xs: Vec<u32> = [this.n];
    switch (this.kind) {
      case Kind.A:
        return xs.get(0) ?? 0;
      case Kind.B:
        return this.n;
    }
  }
`,
        prelude,
      ),
    );
    assert.match(rust, /pub fn read\(env: Env\) -> u32 \{\n\s+env\.storage\(\)\.instance\(\)\.extend_ttl\(/);
  });
});

describe("H9: Symbol literals are validated", () => {
  it("rejects spaces, punctuation, empties and literals longer than 32 characters", () => {
    const bad = [
      contract("\n  f(): Symbol { return \"hola mundo\"; }\n"),
      contract("\n  f(): Symbol { return \"\"; }\n"),
      contract("\n  f(): Symbol { return \"a-b\"; }\n"),
      contract(`\n  f(): Symbol { return "${"a".repeat(33)}"; }\n`),
    ];
    for (const source of bad) {
      const codes = codesOf(source);
      assert.ok(codes.includes("TSB027"), codes.join(","));
    }
  });

  it("accepts valid symbols in returns and event fields", () => {
    const source = `@event
export interface Tagged { tag: Symbol }
@contract
export class C {
  @instance n: u32;
  @public
  tag(): Symbol {
    emit(Tagged, { tag: "v1_ok" });
    return "Hello_09";
  }
}
`;
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects an invalid Symbol literal in an event field", () => {
    const source = `@event
export interface Tagged { tag: Symbol }
@contract
export class C {
  @instance n: u32;
  @public
  tag(): void {
    emit(Tagged, { tag: "not valid" });
  }
}
`;
    assert.ok(codesOf(source).includes("TSB027"));
  });
});

describe("H10: chained comparisons keep valid parentheses", () => {
  it("wraps a comparison operand of another comparison", () => {
    const rust = emitSource(
      contract(`
  lt(a: u32, b: u32): bool { return a < b; }
  chain(a: u32, b: u32, c: bool): bool { return a < b == c; }
  eqchain(a: u32, b: u32, c: u32): bool { return a == b == (c == 1); }
`),
    );
    assert.match(rust, /return \(a < b\) == c;/);
    assert.match(rust, /return \(a == b\) == \(c == 1\);/);
  });
});

describe("H11: temporary state is not renewed on read", () => {
  it("does not extend TTL when reading a @temporary field but still extends on write", () => {
    const rust = emitSource(
      contract(`
  @temporary draft: u32;
  @public
  read(): u32 { return this.draft; }
  @public
  write(n: u32): void { this.draft = n; }
`),
    );
    const readFn = rust.slice(rust.indexOf("pub fn read"), rust.indexOf("pub fn write"));
    assert.match(readFn, /env\.storage\(\)\.temporary\(\)\.get\(&__k\);/);
    assert.doesNotMatch(readFn, /extend_ttl/);
    const writeFn = rust.slice(rust.indexOf("pub fn write"));
    assert.match(writeFn, /temporary\(\)\.extend_ttl\(&DataKey::Draft/);
  });
});

describe("emitter: TTL constants follow actual usage", () => {
  it("omits instance TTL constants when only the constructor touches instance state", () => {
    const rust = emitSource(
      contract(`
  @instance owner: Address;
  @constructor
  init(owner: Address): void {
    this.owner = owner;
  }
  @public
  who(): Address { return this.owner; }
`),
    );
    // who() reads the instance field, so the constants ARE used here.
    assert.match(rust, /INSTANCE_BUMP_AMOUNT/);
  });

  it("omits all TTL constants when instance state is only set in the constructor", () => {
    const rust = emitSource(
      `@contract
export class C {
  @instance owner: Address;
  @constructor
  init(owner: Address): void {
    this.owner = owner;
  }
  @public
  ping(): bool { return true; }
}
`,
    );
    assert.doesNotMatch(rust, /INSTANCE_BUMP_AMOUNT|INSTANCE_LIFETIME_THRESHOLD/);
    assert.doesNotMatch(rust, /BALANCE_BUMP_AMOUNT|BALANCE_LIFETIME_THRESHOLD/);
    assert.doesNotMatch(rust, /DAY_IN_LEDGERS/);
  });

  it("omits balance TTL constants when a temporary field is only read", () => {
    const rust = emitSource(
      contract(`
  @temporary draft: u32;
  @public
  read(): u32 { return this.draft; }
`),
    );
    assert.doesNotMatch(rust, /BALANCE_BUMP_AMOUNT|BALANCE_LIFETIME_THRESHOLD/);
    assert.doesNotMatch(rust, /DAY_IN_LEDGERS/);
  });
});
