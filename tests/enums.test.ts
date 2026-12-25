import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { emitTests } from "../src/compiler/emit-tests.js";
import { codesOf, contract } from "./helpers.js";

const STATUS = "enum Status { Created, Paid, Cancelled }\n";

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

function testsSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitTests(outcome.ir);
}

describe("validate: user enums", () => {
  it("accepts an enum as state, parameter, return type, struct field, Map value and event field", () => {
    const source = contract(
      `
  @instance status: Status;
  @persistent lines: Map<u32, Line>;
  @persistent flags: Map<Address, Status>;

  @constructor
  init(): void {
    this.status = Status.Created;
  }

  advance(next: Status): Status {
    if (this.status == Status.Created && next != Status.Paid) {
      throw Error.A;
    }
    if (this.status == Status.Cancelled || this.status == Status.Paid) {
      return this.status;
    }
    this.status = next;
    emit(Changed, { buyer: contractAddress(), to: next });
    return Status.Created;
  }

  statusOf(): Status {
    return this.status;
  }

  put(owner: Address, line: Line, flag: Status): void {
    owner.requireAuth();
    this.lines.set(1, line);
    this.flags.set(owner, flag);
  }
`,
      `${STATUS}interface Line { sku: u32; status: Status }\n@event\nexport interface Changed { buyer: Address; to: Status }\n@error\nexport enum Error { A = 1 }\n`,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("accepts reading a variant from a struct field and comparing two enum values", () => {
    const source = contract(
      `
  isCancelled(line: Line): bool {
    return line.status == Status.Cancelled;
  }
`,
      `${STATUS}interface Line { sku: u32; status: Status }\n`,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects an enum named Error → TSB002", () => {
    const source = contract(`\n  get(): u32 { return 1; }\n`, "enum Error { A, B }\n");
    assert.ok(codesOf(source).includes("TSB002"));
  });

  it("rejects a duplicate enum name → TSB015", () => {
    const source = contract(
      `\n  get(): u32 { return 1; }\n`,
      "enum Status { Created }\nenum Status { Paid }\n",
    );
    assert.ok(codesOf(source).includes("TSB015"));
  });

  it("rejects an enum that collides with a struct → TSB015", () => {
    const source = contract(
      `\n  get(): u32 { return 1; }\n`,
      "enum Status { Created }\ninterface Status { n: u32 }\n",
    );
    assert.ok(codesOf(source).includes("TSB015"));
  });

  it("rejects a duplicate variant → TSB015", () => {
    const source = contract(
      `\n  get(): u32 { return 1; }\n`,
      "enum Status { Created, Created }\n",
    );
    assert.ok(codesOf(source).includes("TSB015"));
  });

  it("rejects an empty enum → TSB018", () => {
    const source = contract(`\n  get(): u32 { return 1; }\n`, "enum Status {}\n");
    assert.ok(codesOf(source).includes("TSB018"));
  });

  it("rejects a variant with a value → TSB018", () => {
    const source = contract(
      `\n  get(): u32 { return 1; }\n`,
      "enum Status { Created = 1 }\n",
    );
    assert.ok(codesOf(source).includes("TSB018"));
  });

  it("rejects an enum variant name longer than 30 characters → TSB005", () => {
    const long = "V".repeat(31);
    const source = contract(`\n  get(): u32 { return 1; }\n`, `enum Status { ${long} }\n`);
    assert.ok(codesOf(source).includes("TSB005"));
  });

  it("rejects an enum as a Map key → TSB007", () => {
    const source = contract(
      `\n  @persistent byStatus: Map<Status, u32>;\n  get(): u32 { return 1; }\n`,
      STATUS,
    );
    assert.ok(codesOf(source).includes("TSB007"));
  });

  it("rejects an unknown variant → TSB002", () => {
    const source = contract(
      `\n  pick(): Status { return Status.Missing; }\n`,
      STATUS,
    );
    assert.ok(codesOf(source).includes("TSB002"));
  });

  it("rejects comparing two different enums → TSB003", () => {
    const source = contract(
      `\n  same(a: Status, b: Phase): bool { return a == b; }\n`,
      `${STATUS}enum Phase { One, Two }\n`,
    );
    assert.ok(codesOf(source).includes("TSB003"));
  });

  it("rejects returning an enum where a number is expected → TSB003", () => {
    const source = contract(`\n  bad(): u32 { return Status.Paid; }\n`, STATUS);
    assert.ok(codesOf(source).includes("TSB003"));
  });

  it("rejects assigning an enum to a state field of another type → TSB003", () => {
    const source = contract(
      `\n  @instance n: u32;\n  set(): void { this.n = Status.Paid; }\n`,
      STATUS,
    );
    assert.ok(codesOf(source).includes("TSB003"));
  });
});

describe("emit: user enums", () => {
  it("emits a contracttype enum with derives before the structs", () => {
    const rust = emitSource(
      contract(`\n  @instance status: Status;\n  get(): Status { return this.status; }\n`, STATUS),
    );
    assert.match(
      rust,
      /#\[contracttype\]\n#\[derive\(Clone, Debug, Eq, PartialEq\)\]\npub enum Status \{\n    Created,\n    Paid,\n    Cancelled,\n\}/,
    );
    assert.match(rust, /use soroban_sdk::\{contract, contractimpl, contracttype, Env\};/);
    const enumAt = rust.indexOf("pub enum Status");
    const dataKeyAt = rust.indexOf("pub enum DataKey");
    assert.ok(enumAt > 0 && dataKeyAt > enumAt);
  });

  it("emits variant references as Enum::Variant", () => {
    const rust = emitSource(
      contract(
        `
  @instance status: Status;
  @constructor
  init(): void { this.status = Status.Created; }
  pay(): void { this.status = Status.Paid; }
  isPaid(): bool { return this.status == Status.Paid; }
  isOpen(): bool { return this.status != Status.Cancelled; }
`,
        STATUS,
      ),
    );
    assert.match(rust, /set\(&DataKey::Status, &Status::Created\);/);
    assert.match(rust, /set\(&DataKey::Status, &Status::Paid\);/);
    assert.match(rust, /get::<DataKey, Status>\(&DataKey::Status\)\.unwrap\(\) == Status::Paid/);
    assert.match(rust, /get::<DataKey, Status>\(&DataKey::Status\)\.unwrap\(\) != Status::Cancelled/);
  });

  it("emits enum fields in structs, events and Map values without extra types", () => {
    const rust = emitSource(
      contract(
        `
  @persistent lines: Map<u32, Line>;
  @constructor
  init(): void {}
  put(line: Line): void {
    this.lines.set(1, line);
    emit(Changed, { buyer: contractAddress(), to: line.status });
  }
`,
        `${STATUS}interface Line { sku: u32; status: Status }\n@event\nexport interface Changed { buyer: Address; to: Status }\n`,
      ),
    );
    assert.match(rust, /pub status: Status,/);
    assert.match(rust, /pub to: Status,/);
    assert.match(rust, /get::<DataKey, Line>|line\.clone\(\)|line\)/);
  });

  it("uses the enum type in DataKey variants for Map values", () => {
    const rust = emitSource(
      contract(
        `\n  @persistent flags: Map<Address, Status>;\n  get(o: Address): Status { return this.flags.get(o) ?? Status.Created; }\n`,
        STATUS,
      ),
    );
    assert.match(rust, /Flags\(Address\)/);
    assert.match(rust, /unwrap_or\(Status::Created\)/);
  });

  it("emits enum defaults and distinct values into the generated Rust tests", () => {
    const rust = testsSource(
      contract(
        `
  @instance status: Status;

  @constructor
  init(status: Status): void {
    this.status = status;
  }

  advance(next: Status): void {
    this.status = next;
  }
`,
        STATUS,
      ),
    );
    assert.match(rust, /let arg_0: crate::Status = crate::Status::Cancelled;/);
    assert.match(rust, /let contract_id = env\.register\(C, \(arg_0\.clone\(\),\)\);/);
    assert.match(
      rust,
      /assert!\(env\.storage\(\)\.instance\(\)\.get::<DataKey, crate::Status>\(&DataKey::Status\)\.is_some\(\)\);/,
    );
    assert.match(rust, /let _ = client\.try_advance\(&crate::Status::Created\);/);
  });
});
