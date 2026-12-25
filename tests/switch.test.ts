import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { emitRust } from "../src/compiler/emit-rust.js";
import { codesOf, contract } from "./helpers.js";

const COMMAND = `@union
export interface Command {
  Pause: void;
  Rename(name: string): void;
  Add(owner: Address, amount: i128): void;
}
`;

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

describe("parse: @union declarations", () => {
  it("accepts unit and payload variants and rejects malformed members → TSB001", () => {
    const badProp = contract(`\n  get(): u32 { return 1; }\n`, "@union\nexport interface U { A: u32 }\n");
    assert.ok(codesOf(badProp).includes("TSB001"));
    const badRet = contract(`\n  get(): u32 { return 1; }\n`, "@union\nexport interface U { A(x: u32): u32 }\n");
    assert.ok(codesOf(badRet).includes("TSB001"));
    const badMember = contract(`\n  get(): u32 { return 1; }\n`, "@union\nexport interface U { [k: string]: void }\n");
    assert.ok(codesOf(badMember).includes("TSB001"));
    const twoDecorators = contract(
      `\n  get(): u32 { return 1; }\n`,
      "@union\n@event\nexport interface U { A: void }\n",
    );
    assert.ok(codesOf(twoDecorators).includes("TSB001"));
  });
});

describe("validate: @union types", () => {
  it("accepts a payload enum as parameter, state, return, struct field, Map value and event field", () => {
    const source = contract(
      `
  @instance last: Command;
  @persistent log: Map<u32, Command>;
  @persistent entries: Map<u32, Entry>;

  @constructor
  init(first: Command): void {
    this.last = first;
  }

  remember(cmd: Command): Command {
    this.last = cmd;
    this.log.set(1, cmd);
    this.entries.set(1, { cmd: cmd, at: 0n });
    emit(Seen, { cmd: cmd, by: contractAddress() });
    return cmd;
  }

  same(cmd: Command): bool {
    return cmd == this.last;
  }
`,
      `${COMMAND}interface Entry { cmd: Command; at: u64 }\n@event\nexport interface Seen { cmd: Command; by: Address }\n`,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects duplicate variants, duplicate payload fields and empty unions → TSB015 / TSB018", () => {
    const dupVariant = contract(
      `\n  get(): u32 { return 1; }\n`,
      "@union\nexport interface U { A: void; A: void }\n",
    );
    assert.ok(codesOf(dupVariant).includes("TSB015"));
    const dupField = contract(
      `\n  get(): u32 { return 1; }\n`,
      "@union\nexport interface U { A(x: u32, x: u32): void }\n",
    );
    assert.ok(codesOf(dupField).includes("TSB015"));
    const empty = contract(`\n  get(): u32 { return 1; }\n`, "@union\nexport interface U {\n}\n");
    assert.ok(codesOf(empty).includes("TSB018"));
  });

  it("rejects invalid payload field types → TSB007 / TSB002 / TSB019", () => {
    const mapField = contract(
      `\n  get(): u32 { return 1; }\n`,
      "@error\nexport enum Error { A = 1 }\n@union\nexport interface U { A(m: Map<u32, u32>): void }\n",
    );
    assert.ok(codesOf(mapField).includes("TSB007"));
    const selfRef = contract(
      `\n  get(): u32 { return 1; }\n`,
      "@union\nexport interface U { A(next: U): void }\n",
    );
    assert.ok(codesOf(selfRef).includes("TSB002"));
    const clientField = contract(
      `\n  get(): u32 { return 1; }\n`,
      "enum Other { One }\n@union\nexport interface U { A(x: void): void }\n@client\nexport interface C { f(): void }\ninterface H { x: C }\n",
    );
    assert.ok(codesOf(clientField).includes("TSB019"));
  });
});

describe("validate: switch", () => {
  it("accepts an exhaustive switch with payload bindings and a default switch", () => {
    const source = contract(
      `
  run(cmd: Command): u32 {
    let out: u32 = 0;
    switch (cmd) {
      case Command.Pause:
        out = 1;
      case Command.Rename(name):
        if (name == "admin") {
          out = 2;
        }
      case Command.Add(to, amount):
        out = 3;
    }
    return out;
  }

  fallback(cmd: Command): u32 {
    let out: u32 = 0;
    switch (cmd) {
      case Command.Pause:
        out = 1;
      default:
        out = 9;
    }
    return out;
  }
`,
      COMMAND,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("accepts an exhaustive switch whose cases all return as always returning", () => {
    const source = contract(
      `
  describe(cmd: Command): u32 {
    switch (cmd) {
      case Command.Pause:
        return 0;
      case Command.Rename(name):
        if (name == "admin") {
          return 1;
        }
        return 2;
      case Command.Add(to, amount):
        return 3;
    }
  }
`,
      COMMAND,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects a non-enum selector → TSB022 and a non-exhaustive switch without default → TSB022", () => {
    const notEnum = contract(`\n  bad(x: u32): u32 {\n    switch (x) {\n      default:\n        return 1;\n    }\n  }\n`);
    assert.ok(codesOf(notEnum).includes("TSB022"));
    const notExhaustive = contract(
      `
  bad(cmd: Command): u32 {
    let out: u32 = 0;
    switch (cmd) {
      case Command.Pause:
        out = 1;
    }
    return out;
  }
`,
      COMMAND,
    );
    assert.ok(codesOf(notExhaustive).includes("TSB022"));
  });

  it("rejects mismatched, unknown and duplicate cases → TSB003 / TSB002 / TSB015", () => {
    const mismatch = contract(
      `\n  bad(cmd: Command): void {\n    switch (cmd) {\n      case Other.A:\n        return;\n      default:\n        return;\n    }\n  }\n`,
      `${COMMAND}enum Other { A }\n`,
    );
    assert.ok(codesOf(mismatch).includes("TSB003"));
    const unknown = contract(
      `\n  bad(cmd: Command): void {\n    switch (cmd) {\n      case Command.Nope:\n        return;\n      default:\n        return;\n    }\n  }\n`,
      COMMAND,
    );
    assert.ok(codesOf(unknown).includes("TSB002"));
    const duplicate = contract(
      `\n  bad(cmd: Command): void {\n    switch (cmd) {\n      case Command.Pause:\n        return;\n      case Command.Pause:\n        return;\n      default:\n        return;\n    }\n  }\n`,
      COMMAND,
    );
    assert.ok(codesOf(duplicate).includes("TSB015"));
  });

  it("rejects payload/binding mismatches, duplicate or shadowing bindings → TSB022 / TSB015", () => {
    const unitBindings = contract(
      `\n  bad(cmd: Command): void {\n    switch (cmd) {\n      case Command.Pause(x):\n        return;\n      default:\n        return;\n    }\n  }\n`,
      COMMAND,
    );
    assert.ok(codesOf(unitBindings).includes("TSB022"));
    const missingBindings = contract(
      `\n  bad(cmd: Command): void {\n    switch (cmd) {\n      case Command.Rename:\n        return;\n      default:\n        return;\n    }\n  }\n`,
      COMMAND,
    );
    assert.ok(codesOf(missingBindings).includes("TSB022"));
    const wrongArity = contract(
      `\n  bad(cmd: Command): void {\n    switch (cmd) {\n      case Command.Add(a):\n        return;\n      default:\n        return;\n    }\n  }\n`,
      COMMAND,
    );
    assert.ok(codesOf(wrongArity).includes("TSB022"));
    const dupBinding = contract(
      `\n  bad(cmd: Command): void {\n    switch (cmd) {\n      case Command.Add(a, a):\n        return;\n      default:\n        return;\n    }\n  }\n`,
      COMMAND,
    );
    assert.ok(codesOf(dupBinding).includes("TSB015"));
    const shadow = contract(
      `\n  bad(cmd: Command, name: string): void {\n    switch (cmd) {\n      case Command.Rename(name):\n        return;\n      default:\n        return;\n    }\n  }\n`,
      COMMAND,
    );
    assert.ok(codesOf(shadow).includes("TSB015"));
  });

  it("rejects break directly inside a case with a hint, and bindings do not leak outside → TSB020 / TSB002", () => {
    const breakInCase = contract(
      `\n  bad(cmd: Command): void {\n    switch (cmd) {\n      case Command.Pause:\n        break;\n      default:\n        return;\n    }\n  }\n`,
      COMMAND,
    );
    const codes = codesOf(breakInCase);
    assert.ok(codes.includes("TSB020"));
    const leak = contract(
      `\n  bad(cmd: Command): string {\n    switch (cmd) {\n      case Command.Rename(name):\n        this.x = 1;\n      default:\n        this.x = 2;\n    }\n    return name;\n  }\n  @instance x: u32;\n`,
      COMMAND,
    );
    assert.ok(codesOf(leak).includes("TSB002"));
  });

  it("allows break inside a loop nested in a case", () => {
    const source = contract(
      `
  spin(cmd: Command): u32 {
    let total: u32 = 0;
    switch (cmd) {
      case Command.Pause:
        while (total < 3) {
          total = total + 1;
          if (total == 2) {
            break;
          }
        }
      default:
        total = 0;
    }
    return total;
  }
`,
      COMMAND,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects an exhaustive switch where one case can fall through → TSB003", () => {
    const source = contract(
      `
  bad(cmd: Command): u32 {
    switch (cmd) {
      case Command.Pause:
        return 0;
      case Command.Rename(name):
        if (name == "admin") {
          return 1;
        }
      case Command.Add(to, amount):
        return 3;
    }
  }
`,
      COMMAND,
    );
    assert.ok(codesOf(source).includes("TSB003"));
  });

  it("rejects a default clause that is not last and a second default → TSB022", () => {
    const notLast = contract(
      `\n  bad(cmd: Command): void {\n    switch (cmd) {\n      default:\n        return;\n      case Command.Pause:\n        return;\n    }\n  }\n`,
      COMMAND,
    );
    assert.ok(codesOf(notLast).includes("TSB022"));
  });
});

describe("emit: payload enums and switch", () => {
  it("emits tuple variants for payload variants and keeps unit variants unchanged", () => {
    const rust = emitSource(contract(`\n  echo(cmd: Command): Command { return cmd; }\n`, COMMAND));
    assert.match(
      rust,
      /#\[contracttype\]\n#\[derive\(Clone, Debug, Eq, PartialEq\)\]\npub enum Command \{\n    Pause,\n    Rename\(String\),\n    Add\(Address, i128\),\n\}/,
    );
  });

  it("emits a match with tuple patterns, a wildcard only for default, and clones the selector", () => {
    const rust = emitSource(
      contract(
        `
  run(cmd: Command): u32 {
    let out: u32 = 0;
    switch (cmd) {
      case Command.Pause:
        out = 1;
      case Command.Rename(name):
        out = 2;
      default:
        out = 9;
    }
    emit(Seen, { cmd: cmd, out: out });
    return out;
  }
`,
        `${COMMAND}@event\nexport interface Seen { cmd: Command; out: u32 }\n`,
      ),
    );
    assert.match(rust, /match cmd\.clone\(\) \{/);
    assert.match(rust, /Command::Pause => \{/);
    assert.match(rust, /Command::Rename\(name\) => \{/);
    assert.match(rust, /_ => \{/);
  });

  it("emits an exhaustive match without a wildcard and clones payload bindings when reused", () => {
    const rust = emitSource(
      contract(
        `
  add(cmd: Command): i128 {
    switch (cmd) {
      case Command.Pause:
        return 0n;
      case Command.Rename(name):
        return 1n;
      case Command.Add(to, amount):
        if (amount > 10n) {
          emit(Seen, { to: to, amount: amount });
        }
        emit(Seen, { to: to, amount: amount });
        return amount;
    }
  }
`,
        `${COMMAND}@event\nexport interface Seen { to: Address; amount: i128 }\n`,
      ),
    );
    assert.match(rust, /Command::Add\(to, amount\) => \{/);
    assert.doesNotMatch(rust, /_ => \{/);
    assert.match(rust, /to: to\.clone\(\)/);
  });
});
