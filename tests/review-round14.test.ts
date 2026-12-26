import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";

const PRELUDE = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
}
@error
export enum Error { No = 1, Bad = 2, Low = 3 }
`;

const STATE = `
  @instance tk: Address;
  @instance owner: Address;
  @persistent bal: Map<Address, i128>;
  @persistent admins: Map<Address, bool>;
  @persistent list: Vec<Address>;
  @constructor init(tk: Address, owner: Address): void {
    this.tk = tk;
    this.owner = owner;
  }
`;

function contractWith(body: string): string {
  return `${PRELUDE}\n@contract\nexport class C {\n${STATE}\n${body}\n}\n`;
}

function diagnosticsOf(source: string): { code: string; severity: string; message: string }[] {
  return checkSource(source, "z.ts").diagnostics.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
  }));
}

function warningCodes(source: string): string[] {
  return diagnosticsOf(source)
    .filter((d) => d.severity === "warning")
    .map((d) => d.code);
}

// Z1: balance checks that prove nothing.
const VACUOUS = {
  "has-on-numeric-map": `@public
  drain(who: Address): void {
    who.requireAuth();
    if (!this.bal.has(who)) throw Error.No;
    tokenTransfer(this.tk, contractAddress(), who, 100n);
  }`,
  "comparison-with-zero-then-subtract": `@public
  drain(who: Address): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < 0n) throw Error.No;
    this.bal.set(who, b - 100n);
    tokenTransfer(this.tk, contractAddress(), who, 100n);
  }`,
  "comparison-with-zero-then-zero": `@public
  drain(who: Address): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < 0n) throw Error.No;
    this.bal.set(who, 0n);
    tokenTransfer(this.tk, contractAddress(), who, 100n);
  }`,
  "comparison-with-negated-parameter": `@public
  drain(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b >= -x) {
      this.bal.set(who, b - x);
      tokenTransfer(this.tk, contractAddress(), who, x);
    }
  }`,
  "write-the-same-balance": `@public
  drain(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.No;
    this.bal.set(who, b);
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "write-the-balance-plus-x": `@public
  drain(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.No;
    this.bal.set(who, b + x);
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
};

// Z4: correct shapes that used to be flagged.
const CORRECT = {
  "remainder-then-debit": `withdraw(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    const r: i128 = b - x;
    if (r < 0n) throw Error.Low;
    this.bal.set(who, r);
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "comparison-in-a-boolean-local": `pay(who: Address, x: i128): void {
    who.requireAuth();
    const ok: bool = who == this.owner;
    if (!ok) throw Error.Bad;
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
  "whitelist-search-loop": `pay(who: Address, x: i128): void {
    who.requireAuth();
    let ok: bool = false;
    for (const a of this.list) {
      if (a == who) { ok = true; }
    }
    if (!ok) throw Error.Bad;
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`,
};

describe("Z1: vacuous balance checks do not vouch for a payout", () => {
  for (const [name, body] of Object.entries(VACUOUS)) {
    it(`warns TSB103 for ${name}`, () => {
      assert.deepEqual(warningCodes(contractWith(body)), ["TSB103"], name);
    });
  }
});

describe("Z4: remainder checks, boolean locals and whitelist loops stay clean", () => {
  for (const [name, body] of Object.entries(CORRECT)) {
    it(`leaves ${name} clean`, () => {
      assert.deepEqual(warningCodes(contractWith(body)), [], name);
    });
  }

  it("accepts the inverted flag (bad = who != this.owner; if (bad) throw)", () => {
    const body = `drain(who: Address): void {
      who.requireAuth();
      const bad: bool = who != this.owner;
      if (bad) throw Error.Bad;
      tokenTransfer(this.tk, contractAddress(), who, 100n);
    }`;
    assert.deepEqual(warningCodes(contractWith(body)), []);
  });

  it("still warns for a flag that starts true", () => {
    const body = `drain(who: Address): void {
      who.requireAuth();
      let ok: bool = true;
      for (const a of this.list) {
        if (a == who) { ok = false; }
      }
      if (!ok) throw Error.Bad;
      tokenTransfer(this.tk, contractAddress(), who, 100n);
    }`;
    assert.ok(warningCodes(contractWith(body)).includes("TSB103"));
  });
});

describe("Z3: a mutated local Vec no longer carries the state mark", () => {
  it("warns TSB103 when a local Vec read from state is overwritten with caller data", () => {
    const body = `drain(who: Address): void {
      let v: Vec<Address> = this.list;
      v.set(0, who);
      const a: Address = v.get(0) ?? this.owner;
      a.requireAuth();
      tokenTransfer(this.tk, contractAddress(), who, 100n);
    }`;
    assert.deepEqual(warningCodes(contractWith(body)), ["TSB103"]);
  });

  it("warns TSB103 when push appends caller data to a state copy", () => {
    const body = `drain(who: Address): void {
      let v: Vec<Address> = this.list;
      v.push(who);
      const a: Address = v.get(v.len() - 1) ?? this.owner;
      a.requireAuth();
      tokenTransfer(this.tk, contractAddress(), who, 100n);
    }`;
    assert.deepEqual(warningCodes(contractWith(body)), ["TSB103"]);
  });
});

describe("Z2: overwriting a trusted field from a public method is advisory TSB101", () => {
  const twoMethods = (setter: string) => `@contract
export class C {
  @instance tk: Address;
  @instance owner: Address;
  @constructor init(tk: Address, owner: Address): void {
    this.tk = tk;
    this.owner = owner;
  }
  ${setter}
  @public
  f(who: Address): void {
    this.owner.requireAuth();
    tokenTransfer(this.tk, contractAddress(), who, 100n);
  }
}
`;

  it("warns on the @public setter that a payout trusts", () => {
    const source = twoMethods(`@public
  g(o: Address): void {
    o.requireAuth();
    this.owner = o;
  }`);
    const warnings = diagnosticsOf(source).filter((d) => d.severity === "warning");
    assert.deepEqual(
      warnings.map((d) => d.code),
      ["TSB101"],
    );
    assert.match(warnings[0]?.message ?? "", /'g' lets any caller overwrite 'this\.owner', and 'f' pays/);
  });

  it("can be allowed per method with // @allow TSB101: reason", () => {
    const source = twoMethods(`// @allow TSB101: escrow stores the buyer once
  @public
  g(o: Address): void {
    o.requireAuth();
    this.owner = o;
  }`);
    assert.deepEqual(warningCodes(source), []);
  });
});

describe("Z5: @allow needs a reason and invalid or unused markers warn TSB102", () => {
  const drain = (pre: string) => contractWith(`${pre}
  @public
  drain(to: Address, x: i128): void {
    to.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }
  @public
  pay(to: Address, x: i128): void {
    this.owner.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`);

  it("accepts a valid marker without any TSB102", () => {
    assert.deepEqual(warningCodes(drain("// @allow TSB103: demo faucet")), []);
  });

  it("ignores a marker without a reason and says so", () => {
    const diagnostics = diagnosticsOf(drain("// @allow TSB103"));
    assert.deepEqual(
      diagnostics.map((d) => d.code).sort(),
      ["TSB102", "TSB103"],
    );
    assert.match(
      diagnostics.find((d) => d.code === "TSB102")?.message ?? "",
      /add the reason/,
    );
  });

  it("ignores a block comment, an unknown code and a blank line before the method", () => {
    for (const pre of ["/* @allow TSB103: x */", "// @allow TSB100: x", "// @allow TSB103: x\n"]) {
      const codes = warningCodes(drain(pre));
      assert.ok(codes.includes("TSB102"), pre);
      assert.ok(codes.includes("TSB103"), pre);
    }
  });

  it("reports an unused marker", () => {
    const source = contractWith(`// @allow TSB103: no longer needed
  @public
  pay(to: Address, x: i128): void {
    this.owner.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`);
    const diagnostics = diagnosticsOf(source);
    assert.deepEqual(diagnostics.map((d) => d.code), ["TSB102"]);
    assert.match(diagnostics[0]?.message ?? "", /is not needed/);
  });
});
