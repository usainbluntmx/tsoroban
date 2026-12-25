import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";
import { containsThrow, pascalCase } from "../src/compiler/ir.js";
import type { ContractIR } from "../src/compiler/ir.js";
import { examplePath } from "./helpers.js";

function irOfExample(name: string): ContractIR {
  const source = readFileSync(examplePath(name), "utf8");
  const outcome = checkSource(source, name);
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return outcome.ir;
}

describe("ir: helpers", () => {
  it("pascal-cases snake_case and camelCase names", () => {
    assert.equal(pascalCase("balances"), "Balances");
    assert.equal(pascalCase("from_balance"), "FromBalance");
    assert.equal(pascalCase("myField"), "MyField");
    assert.equal(pascalCase("x"), "X");
  });

  it("detects throw statements at any nesting level", () => {
    const throwStmt = { kind: "throw" as const, variant: "A", line: 1, col: 1 };
    const assign = {
      kind: "assign" as const,
      target: { kind: "state" as const, name: "x" },
      value: { kind: "ident" as const, name: "a", line: 1, col: 1 },
      line: 1,
      col: 1,
    };
    assert.equal(containsThrow([assign]), false);
    assert.equal(containsThrow([throwStmt]), true);
    assert.equal(
      containsThrow([
        { kind: "while", test: { kind: "bool", value: true, line: 1, col: 1 }, body: [throwStmt], line: 1, col: 1 },
      ]),
      true,
    );
    assert.equal(
      containsThrow([
        {
          kind: "if",
          test: { kind: "bool", value: true, line: 1, col: 1 },
          then: [assign],
          else: [throwStmt],
          line: 1,
          col: 1,
        },
      ]),
      true,
    );
  });
});

describe("ir: token", () => {
  const ir = irOfExample("token/token.ts");

  it("names the contract and lists state with durability", () => {
    assert.equal(ir.name, "Token");
    assert.deepEqual(
      ir.state.map((field) => [field.name, field.rustVariant, field.durability, field.isMap]),
      [
        ["admin", "Admin", "instance", false],
        ["decimals", "Decimals", "instance", false],
        ["name", "Name", "instance", false],
        ["symbol", "Symbol", "instance", false],
        ["balances", "Balances", "persistent", true],
      ],
    );
  });

  it("describes the Map field key and value types", () => {
    const balances = ir.state.find((field) => field.name === "balances");
    assert.ok(balances);
    assert.equal(balances.keyType?.name, "Address");
    assert.equal(balances.valueType?.name, "i128");
  });

  it("lists the error enum and events", () => {
    assert.equal(ir.errorEnum?.name, "Error");
    assert.deepEqual(ir.errorEnum?.variants, [
      { name: "InvalidAmount", value: 1 },
      { name: "InsufficientBalance", value: 2 },
    ]);
    assert.deepEqual(
      ir.events.map((event) => [event.name, event.fields.map((field) => field.name)]),
      [
        ["Mint", ["to", "amount"]],
        ["Transfer", ["from", "to", "amount"]],
      ],
    );
  });

  it("maps functions, the constructor name and the Result flag", () => {
    assert.deepEqual(
      ir.functions.map((fn) => [fn.rustName, fn.isConstructor, fn.returnsResult]),
      [
        ["__constructor", true, false],
        ["mint", false, true],
        ["balance", false, false],
        ["transfer", false, true],
      ],
    );
  });

  it("records the features the emitter needs", () => {
    assert.deepEqual(ir.features, {
      usesTokenTransfer: false,
      usesContractAddress: false,
      usesNow: false,
      usesInstance: true,
      usesPersistent: true,
      usesTemporary: false,
      usesEvents: true,
      usesErrors: true,
    });
  });
});

describe("ir: escrow", () => {
  const ir = irOfExample("escrow/escrow.ts");

  it("records cross-contract and ledger features", () => {
    assert.equal(ir.name, "Escrow");
    assert.equal(ir.features.usesTokenTransfer, true);
    assert.equal(ir.features.usesContractAddress, true);
    assert.equal(ir.features.usesNow, true);
    assert.equal(ir.features.usesEvents, true);
    assert.equal(ir.features.usesErrors, true);
  });

  it("marks every method that throws as returning a Result", () => {
    assert.deepEqual(
      ir.functions.map((fn) => [fn.rustName, fn.returnsResult, fn.params.length]),
      [
        ["__constructor", false, 5],
        ["fund", true, 0],
        ["release", true, 0],
        ["refund", true, 0],
      ],
    );
  });

  it("keeps state fields in declaration order", () => {
    assert.deepEqual(
      ir.state.map((field) => field.name),
      ["buyer", "seller", "token", "amount", "deadline", "funded", "released"],
    );
  });
});

describe("ir: counter", () => {
  const ir = irOfExample("counter/counter.ts");

  it("has no events, errors or cross-contract features", () => {
    assert.equal(ir.name, "Counter");
    assert.equal(ir.errorEnum, undefined);
    assert.deepEqual(ir.events, []);
    assert.deepEqual(ir.features, {
      usesTokenTransfer: false,
      usesContractAddress: false,
      usesNow: false,
      usesInstance: true,
      usesPersistent: false,
      usesTemporary: false,
      usesEvents: false,
      usesErrors: false,
    });
  });

  it("marks value-returning functions as plain returns", () => {
    assert.deepEqual(
      ir.functions.map((fn) => [fn.rustName, fn.returnType.name, fn.returnsResult]),
      [
        ["increment", "u32", false],
        ["value", "u32", false],
      ],
    );
  });
});

describe("ir: generic contracts", () => {
  it("supports structs, temporary storage and typed parameters", () => {
    const source = `
interface Note { owner: Address; text: string }
@contract
export class Notes {
  @temporary draft: string;
  @persistent notes: Map<Address, Note>;
  keep(owner: Address, note: Note): void {
    owner.requireAuth();
    this.notes.set(owner, note);
  }
}
`;
    const outcome = checkSource(source, "notes.ts");
    assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
    const ir = outcome.ir as ContractIR;
    assert.deepEqual(ir.structs, [
      { name: "Note", fields: [{ name: "owner", type: { name: "Address", args: [] } }, { name: "text", type: { name: "string", args: [] } }] },
    ]);
    assert.equal(ir.state.find((field) => field.name === "draft")?.durability, "temporary");
    assert.equal(ir.features.usesTemporary, true);
    assert.equal(ir.state.find((field) => field.name === "notes")?.valueType?.name, "Note");
  });
});
