import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { contract, codesOf, diagnosticsOf, examplePath } from "./helpers.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

function exampleRust(name: string): string {
  const file = `${name}/${name}.ts`;
  const source = readFileSync(examplePath(file), "utf8");
  const outcome = checkSource(source, file);
  assert.deepEqual(outcome.diagnostics, []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

describe("P1-1: compiler temporary names cannot collide with user locals", () => {
  for (const name of ["__k", "__o", "__v"]) {
    it(`rejects the local '${name}' with TSB026`, () => {
      const codes = codesOf(contract(`\n  @instance n: u32;\n  f(): void {\n    const ${name}: u32 = 1;\n    this.n = ${name};\n  }\n`));
      assert.ok(codes.includes("TSB026"), codes.join(","));
    });
  }

  it("rejects parameters and switch bindings starting with __ as well", () => {
    assert.ok(codesOf(contract("\n  f(__x: u32): u32 { return __x; }\n")).includes("TSB026"));
    const source = `@union
export interface Command {
  Set(__b: u32): void;
  Clear: void;
}
@contract
export class C {
  @instance n: u32;
  apply(cmd: Command): void {
    switch (cmd) {
      case Command.Set(__b):
        this.n = __b;
      case Command.Clear:
        this.n = 0;
    }
  }
}
`;
    assert.ok(codesOf(source).includes("TSB026"));
  });

  it("rejects methods and state fields starting with __", () => {
    assert.ok(codesOf(contract("\n  @instance n: u32;\n  __m(): void { this.n = 1; }\n")).includes("TSB026"));
    assert.ok(codesOf(contract("\n  @instance __n: u32;\n")).includes("TSB026"));
  });

  it("keeps the reproduced shadowing cases out of the emitter", () => {
    const source = `@contract
export class C {
  @instance n: u32;
  fallbackShadow(who: Address): u32 {
    const __o: u32 = 7;
    return this.balances.get(who) ?? __o;
  }
  @persistent balances: Map<Address, u32>;
  setShadow(who: Address): void {
    const __k: u32 = 9;
    this.balances.set(who, __k);
  }
  @persistent items: Vec<u32>;
  pushShadow(): void {
    const __v: u32 = 5;
    this.items.push(__v);
  }
}
`;
    const codes = codesOf(source);
    assert.ok(codes.filter((c) => c === "TSB026").length >= 3, codes.join(","));
  });
});

describe("P2-1/P2-2: integer literal ranges are checked with the sign applied", () => {
  it("accepts the i64 and i128 boundaries and emits them as negative literals", () => {
    const rust = emitSource(
      contract(`
  @public
  mins(): i64 {
    const a: i64 = -9223372036854775808n;
    const b: i128 = -170141183460469231731687303715884105728n;
    const c: i128 = 170141183460469231731687303715884105727n;
    return a;
  }
`),
    );
    assert.match(rust, /let a: i64 = -9223372036854775808i64;/);
    assert.match(rust, /let b: i128 = -170141183460469231731687303715884105728i128;/);
    assert.match(rust, /let c: i128 = 170141183460469231731687303715884105727i128;/);
  });

  it("rejects values just outside the i64 and i128 boundaries", () => {
    assert.ok(codesOf(contract("\n  f(): i64 { return -9223372036854775809n; }\n")).includes("TSB003"));
    assert.ok(codesOf(contract("\n  f(): i64 { return 9223372036854775808n; }\n")).includes("TSB003"));
    assert.ok(
      codesOf(contract("\n  f(): i128 { return -170141183460469231731687303715884105729n; }\n")).includes("TSB003"),
    );
    assert.ok(
      codesOf(contract("\n  f(): i128 { return 170141183460469231731687303715884105728n; }\n")).includes("TSB003"),
    );
    assert.ok(
      codesOf(contract("\n  @instance n: u32;\n  @public\n  g(): void { this.n = 1; }\n  @public\n  bad(): i128 { return 999999999999999999999999999999999999999999n; }\n")).includes("TSB003"),
    );
  });

  it("rejects negative literals for unsigned types and unary minus on unsigned values", () => {
    assert.ok(codesOf(contract("\n  f(): u64 { return -1n; }\n")).includes("TSB003"));
    assert.ok(codesOf(contract("\n  f(x: u64): u64 { return -x; }\n")).includes("TSB003"));
    assert.ok(codesOf(contract("\n  f(x: u32): u32 { return -x; }\n")).includes("TSB003"));
  });
});

describe("P2-4: CLI deploy validates the network before building", () => {
  it("rejects an unknown network with exit 2 and never tries to read or build", () => {
    const dir = mkdtempSync(join(tmpdir(), "tsoroban-net-"));
    const file = join(dir, "missing.ts");
    writeFileSync(join(dir, "placeholder"), "");
    const result = spawnSync(
      process.execPath,
      [cliPath, "deploy", file, "--network", "devnet", "--source", "dev"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 2);
    assert.match(result.stderr, /unknown network 'devnet'/);
    assert.match(result.stderr, /futurenet or localnet/);
  });
});

describe("P2-6: example logic after the review", () => {
  it("escrow rejects a non-positive amount in fund and reads each instance field once", () => {
    const rust = exampleRust("escrow");
    assert.match(rust, /InvalidAmount = 4/);
    const fund = rust.slice(rust.indexOf("pub fn fund"), rust.indexOf("pub fn release"));
    assert.match(fund, /if amount <= 0 \{/);
    assert.match(fund, /return Err\(ContractError::InvalidAmount\)/);
    assert.equal(fund.match(/DataKey::Buyer/g)?.length, 1, "Buyer is read once in fund");
    assert.equal(fund.match(/DataKey::Amount/g)?.length, 1, "Amount is read once in fund");
    assert.equal(fund.match(/DataKey::Token/g)?.length, 1, "Token is read once in fund");
  });

  it("registry caps at 100, has() checks active and register can reuse an inactive slot", () => {
    const rust = exampleRust("registry");
    assert.doesNotMatch(rust, /next = 99/);
    const has = rust.slice(rust.indexOf("pub fn has"), rust.indexOf("pub fn count"));
    assert.match(has, /return current\.active;/);
    const register = rust.slice(rust.indexOf("pub fn register"), rust.indexOf("pub fn bump"));
    assert.match(register, /let existing: Profile = /);
    assert.match(register, /if existing\.active \{/);
    assert.match(register, /return Err\(ContractError::NameTaken\)/);
  });

  it("notes keeps hasNote a pure view and protects pin() with requireAuth", () => {
    const rust = exampleRust("notes");
    const hasNote = rust.slice(rust.indexOf("pub fn hasNote"), rust.indexOf("pub fn pin"));
    assert.doesNotMatch(hasNote, /DataKey::Pinned/);
    assert.doesNotMatch(hasNote, /\.set\(/);
    const pin = rust.slice(rust.indexOf("pub fn pin"), rust.indexOf("pub fn noteAt"));
    assert.match(pin, /require_auth\(\);/);
    assert.match(pin, /__v\.push_back\(index\)/);
    assert.match(pin, /DataKey::Pinned, &__v/);
  });

  it("vault documents that withdraw burns the destination's shares and cannot redirect them", () => {
    const source = readFileSync(examplePath("vault/vault.ts"), "utf8");
    assert.match(source, /burns `to`'s shares/);
    assert.match(source, /cannot redirect/);
    assert.match(source, /this\.shares\.get\(to\)/);
  });
});

describe("P2-7: demo-fresh does not swallow stderr", () => {
  it("keeps stderr visible for deploy, invoke and the demo (only probe checks stay quiet)", () => {
    const script = readFileSync(new URL("../../scripts/demo-fresh.sh", import.meta.url), "utf8");
    for (const line of script.split("\n")) {
      if (!line.includes("2>/dev/null") && !line.includes("2>&1")) continue;
      if (line.includes("command -v ") || line.includes("stellar keys address ")) continue;
      assert.fail(`stderr is hidden on this line: ${line}`);
    }
  });
});

describe("movesOwnFunds follows contractAddress() through locals", () => {
  it("still warns about the contract's own funds when the address is stored in a local", () => {
    const diagnostics = diagnosticsOf(
      contract(
        "  @instance token: Address;\n  drain(to: Address, amount: i128): void {\n    const vault: Address = contractAddress();\n    tokenTransfer(this.token, vault, to, amount);\n  }\n",
      ),
    );
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.code, "TSB100");
    assert.match(diagnostics[0]?.message ?? "", /contract's own funds/);
  });

  it("tracks reassignment of a local to contractAddress()", () => {
    const diagnostics = diagnosticsOf(
      contract(
        "  @instance token: Address;\n  drain(from: Address, to: Address, amount: i128): void {\n    let source: Address = from;\n    source = contractAddress();\n    tokenTransfer(this.token, source, to, amount);\n  }\n",
      ),
    );
    assert.match(diagnostics[0]?.message ?? "", /contract's own funds/);
  });

  it("does not flag a plain external transfer from another address", () => {
    const diagnostics = diagnosticsOf(
      contract(
        "  @instance token: Address;\n  pay(from: Address, to: Address, amount: i128): void {\n    from.requireAuth();\n    tokenTransfer(this.token, from, to, amount);\n  }\n",
      ),
    );
    assert.deepEqual(diagnostics, []);
  });
});
