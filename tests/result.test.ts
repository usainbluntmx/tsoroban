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
export enum Error { A = 1, B = 2, C = 3 }
`;

function emitSource(source: string): string {
  const outcome = checkSource(source, "inline.ts");
  assert.deepEqual(outcome.diagnostics.filter((d) => d.severity === "error"), []);
  assert.ok(outcome.ir);
  return emitRust(outcome.ir).rust;
}

const PAY = `
  pay(token: Address, from: Address, to: Address, amount: i128): u32 {
    from.requireAuth();
    const c: Token = clientAt(Token, token);
    const res: Result<void> = tryCall(c.transfer(from, to, amount));
    switch (res) {
      case Result.Ok:
        return 0;
      case Result.Err(err):
        switch (err) {
          case InvokeError.Contract(code):
            if (code == 2) {
              throw Error.B;
            }
            return code;
          case InvokeError.Abort:
            throw Error.C;
        }
    }
  }
`;

describe("validate: Result<T> and InvokeError", () => {
  it("accepts Result<void> and Result<T> locals from tryCall with nested switches", () => {
    const source = contract(
      `${PAY}
  peek(token: Address, owner: Address): i128 {
    const c: Token = clientAt(Token, token);
    const res: Result<i128> = tryCall(c.balance(owner));
    switch (res) {
      case Result.Ok(amount):
        return amount;
      case Result.Err(_):
        return 0n;
    }
  }
`,
      `${TOKEN_CLIENT}${ERROR}`,
    );
    assert.deepEqual(codesOf(source), []);
  });

  it("rejects Result in state, parameters, returns, struct fields, events, Map/Vec and union payloads → TSB023", () => {
    const state = contract(`\n  @instance res: Result<u32>;\n  get(): u32 { return 1; }\n`);
    assert.ok(codesOf(state).includes("TSB023"));
    const param = contract(`\n  bad(res: Result<u32>): void {}\n`);
    assert.ok(codesOf(param).includes("TSB023"));
    const ret = contract(`\n  bad(): Result<u32> { return 1; }\n`);
    assert.ok(codesOf(ret).includes("TSB023"));
    const structField = contract(`\n  get(): u32 { return 1; }\n`, "interface Box { res: Result<u32> }\n");
    assert.ok(codesOf(structField).includes("TSB023"));
    const eventField = contract(
      `\n  get(): u32 { return 1; }\n`,
      "@event\nexport interface Seen { res: Result<u32> }\n",
    );
    assert.ok(codesOf(eventField).includes("TSB023"));
    const mapValue = contract(`\n  @persistent m: Map<u32, Result<u32>>;\n  get(): u32 { return 1; }\n`);
    assert.ok(codesOf(mapValue).includes("TSB023"));
    const vecElement = contract(`\n  get(v: Vec<Result<u32>>): u32 { return 1; }\n`);
    assert.ok(codesOf(vecElement).includes("TSB023"));
    const unionField = contract(
      `\n  get(): u32 { return 1; }\n`,
      "@union\nexport interface U { A(res: Result<u32>): void }\n",
    );
    assert.ok(codesOf(unionField).includes("TSB023"));
  });

  it("rejects malformed Result types and InvokeError declarations → TSB023", () => {
    for (const annotation of ["Result", "Result<u32, u32>", "Result<Map<u32, u32>>", "Result<Result<u32>>", "Result<InvokeError>"]) {
      const source = contract(`\n  bad(): u32 {\n    const res: ${annotation} = 1;\n    return 1;\n  }\n`);
      assert.ok(codesOf(source).includes("TSB023"), annotation);
    }
    const invokeLocal = contract(`\n  bad(): u32 {\n    const err: InvokeError = 1;\n    return 1;\n  }\n`);
    assert.ok(codesOf(invokeLocal).includes("TSB023"));
  });

  it("requires tryCall initializers, checks T and rejects bool annotations → TSB023 / TSB003", () => {
    const literal = contract(`\n  bad(token: Address): void {\n    const res: Result<i128> = 5n;\n  }\n`);
    assert.ok(codesOf(literal).includes("TSB023"));
    const directCall = contract(
      `\n  bad(token: Address, owner: Address): void {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = c.balance(owner);\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(directCall).includes("TSB023"));
    const wrongT = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): void {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.transfer(from, to, amount));\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(wrongT).includes("TSB003"));
    const boolAnnotation = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): void {\n    const c: Token = clientAt(Token, token);\n    const ok: bool = tryCall(c.transfer(from, to, amount));\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(boolAnnotation).includes("TSB003"));
    const copy = contract(
      `\n  bad(token: Address, owner: Address): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    const again: Result<i128> = res;\n    return 1n;\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(copy).includes("TSB023"));
  });

  it("rejects using Result values as data → TSB003", () => {
    const arith = contract(
      `\n  bad(token: Address, owner: Address): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    return res + 1n;\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(arith).includes("TSB003"));
    const compare = contract(
      `\n  bad(token: Address, owner: Address): bool {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    return res == res;\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(compare).includes("TSB003"));
    const auth = contract(
      `\n  bad(token: Address, owner: Address): void {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    res.requireAuth();\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(auth).includes("TSB008"));
  });

  it("validates Result switches: labels, variant names, bindings and exhaustiveness → TSB003 / TSB002 / TSB022 / TSB015", () => {
    const wrongEnum = contract(
      `\n  bad(token: Address): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(token, token, 1n));\n    switch (res) {\n      case Token.Ok:\n        return 0;\n      default:\n        return 1;\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(wrongEnum).includes("TSB003"));
    const unknownVariant = contract(
      `\n  bad(token: Address): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(token, token, 1n));\n    switch (res) {\n      case Result.Nope:\n        return 0;\n      default:\n        return 1;\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(unknownVariant).includes("TSB002"));
    const notExhaustive = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(from, to, amount));\n    switch (res) {\n      case Result.Ok:\n        return 0;\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(notExhaustive).includes("TSB022"));
    const okBindingOnVoid = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(from, to, amount));\n    switch (res) {\n      case Result.Ok(v):\n        return 0;\n      default:\n        return 1;\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(okBindingOnVoid).includes("TSB022"));
    const okWithoutBinding = contract(
      `\n  bad(token: Address, owner: Address): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    switch (res) {\n      case Result.Ok:\n        return 0;\n      default:\n        return 1;\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(okWithoutBinding).includes("TSB022"));
    const errWithoutBinding = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(from, to, amount));\n    switch (res) {\n      case Result.Ok:\n        return 0;\n      case Result.Err:\n        return 1;\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(errWithoutBinding).includes("TSB022"));
    const duplicate = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(from, to, amount));\n    switch (res) {\n      case Result.Ok:\n        return 0;\n      case Result.Ok:\n        return 1;\n      default:\n        return 2;\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(duplicate).includes("TSB015"));
  });

  it("validates InvokeError switches: payload types and exhaustiveness", () => {
    const ok = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(from, to, amount));\n    switch (res) {\n      case Result.Ok:\n        return 0;\n      case Result.Err(err):\n        switch (err) {\n          case InvokeError.Contract(code):\n            return code + 1;\n          case InvokeError.Abort:\n            return 9;\n        }\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.deepEqual(codesOf(ok), []);
    const notExhaustive = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(from, to, amount));\n    switch (res) {\n      case Result.Ok:\n        return 0;\n      case Result.Err(err):\n        switch (err) {\n          case InvokeError.Contract(code):\n            return code;\n        }\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(notExhaustive).includes("TSB022"));
    const codeBindingMissing = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(from, to, amount));\n    switch (res) {\n      case Result.Ok:\n        return 0;\n      case Result.Err(err):\n        switch (err) {\n          case InvokeError.Contract:\n            return 1;\n          case InvokeError.Abort:\n            return 2;\n        }\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(codeBindingMissing).includes("TSB022"));
    const wrongCodeType = contract(
      `\n  bad(token: Address, from: Address, to: Address, amount: i128): u32 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<void> = tryCall(c.transfer(from, to, amount));\n    switch (res) {\n      case Result.Ok:\n        return 0;\n      case Result.Err(err):\n        switch (err) {\n          case InvokeError.Contract(code):\n            if (code == 2n) {\n              return 1;\n            }\n            return 2;\n          case InvokeError.Abort:\n            return 3;\n        }\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(wrongCodeType).includes("TSB003"));
  });

  it("counts Result and InvokeError switches for always-returning methods", () => {
    const accepted = contract(`${PAY}`, `${TOKEN_CLIENT}${ERROR}`);
    assert.deepEqual(codesOf(accepted), []);
    const missingReturn = contract(
      `
  miss(token: Address, owner: Address): i128 {
    const c: Token = clientAt(Token, token);
    const res: Result<i128> = tryCall(c.balance(owner));
    switch (res) {
      case Result.Ok(amount):
        if (amount > 0n) {
          return amount;
        }
      case Result.Err(_):
        return 0n;
    }
  }
`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(missingReturn).includes("TSB003"));
    const missingNested = contract(
      `
  half(token: Address, from: Address, to: Address, amount: i128): i128 {
    const c: Token = clientAt(Token, token);
    const res: Result<void> = tryCall(c.transfer(from, to, amount));
    switch (res) {
      case Result.Ok:
        return 1n;
      case Result.Err(err):
        switch (err) {
          case InvokeError.Contract(_):
            return 2n;
          case InvokeError.Abort:
            if (amount > 0n) {
              return 3n;
            }
        }
    }
  }
`,
      `${TOKEN_CLIENT}${ERROR}`,
    );
    assert.ok(codesOf(missingNested).includes("TSB003"));
  });

  it("accepts the _ wildcard binding in enum and Result cases and rejects using it as a value", () => {
    const source = contract(
      `\n  bad(token: Address, owner: Address): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    switch (res) {\n      case Result.Ok(_):\n        return 0n;\n      case Result.Err(_):\n        return 1n;\n    }\n  }\n`,
      TOKEN_CLIENT,
    );
    assert.deepEqual(codesOf(source), []);
    const used = contract(
      `\n  bad(token: Address, owner: Address): i128 {\n    const c: Token = clientAt(Token, token);\n    const res: Result<i128> = tryCall(c.balance(owner));\n    switch (res) {\n      case Result.Ok(amount):\n        return amount;\n      case Result.Err(_):\n        return 0n;\n    }\n  }\n  leak(): i128 { return _; }\n`,
      TOKEN_CLIENT,
    );
    assert.ok(codesOf(used).includes("TSB002"));
  });
});

describe("emit: Result<T> and InvokeError", () => {
  it("emits try_* client methods returning Result<T, soroban_sdk::InvokeError>", () => {
    const rust = emitSource(
      contract(
        `
  pay(token: Address, from: Address, to: Address, amount: i128): bool {
    from.requireAuth();
    const c: Token = clientAt(Token, token);
    const res: Result<void> = tryCall(c.transfer(from, to, amount));
    switch (res) {
      case Result.Ok:
        return true;
      case Result.Err(_):
        return false;
    }
  }
`,
        TOKEN_CLIENT,
      ),
    );
    assert.match(
      rust,
      /pub fn try_transfer\(&self, from: &Address, to: &Address, amount: &i128\) -> Result<\(\), soroban_sdk::InvokeError> \{/,
    );
    assert.match(
      rust,
      /match self\.env\.try_invoke_contract::<\(\), soroban_sdk::InvokeError>\(&self\.address, &Symbol::new\(self\.env, "transfer"\), args\) \{/,
    );
    assert.match(rust, /Ok\(Ok\(value\)\) => Ok\(value\),/);
    assert.match(rust, /Ok\(Err\(_\)\) => Err\(soroban_sdk::InvokeError::Abort\),/);
    assert.match(rust, /Err\(Ok\(error\)\) => Err\(error\),/);
    assert.match(rust, /Err\(Err\(_\)\) => Err\(soroban_sdk::InvokeError::Abort\),/);
    assert.match(rust, /pub fn try_balance\(&self, owner: &Address\) -> Result<i128, soroban_sdk::InvokeError> \{/);
    assert.match(rust, /let res: Result<\(\), soroban_sdk::InvokeError> = c\.try_transfer\(&from, &to, &amount\);/);
    assert.match(rust, /match res \{/);
    assert.match(rust, /Ok\(_\) => \{/);
    assert.match(rust, /Err\(_\) => \{/);
  });

  it("emits nested match on InvokeError and returns Ok(...) in throwing methods", () => {
    const rust = emitSource(contract(`${PAY}`, `${TOKEN_CLIENT}${ERROR}`));
    assert.match(rust, /let res: Result<\(\), soroban_sdk::InvokeError> = c\.try_transfer\(&from, &to, &amount\);/);
    assert.match(rust, /Err\(err\) => \{/);
    assert.match(rust, /match err \{/);
    assert.match(rust, /soroban_sdk::InvokeError::Contract\(code\) => \{/);
    assert.match(rust, /soroban_sdk::InvokeError::Abort => \{/);
    assert.match(rust, /return Err\(ContractError::B\);/);
    assert.doesNotMatch(rust, /er\.clone\(\)|err\.clone\(\)/);
  });

  it("emits Result<i128> locals with Ok(amount) bindings and wildcard enum patterns", () => {
    const rust = emitSource(
      contract(
        `
  peek(token: Address, owner: Address): i128 {
    const c: Token = clientAt(Token, token);
    const res: Result<i128> = tryCall(c.balance(owner));
    switch (res) {
      case Result.Ok(amount):
        return amount;
      case Result.Err(_):
        return 0n;
    }
  }
`,
        TOKEN_CLIENT,
      ),
    );
    assert.match(rust, /let res: Result<i128, soroban_sdk::InvokeError> = c\.try_balance\(&owner\);/);
    assert.match(rust, /Ok\(amount\) => \{/);
    assert.match(rust, /Err\(_\) => \{/);
  });

  it("emits try_* client methods even when no tryCall uses them", () => {
    const rust = emitSource(
      contract(
        `\n  flag(): bool {\n    const c: Token = clientAt(Token, contractAddress());\n    return true;\n  }\n`,
        TOKEN_CLIENT,
      ),
    );
    assert.match(rust, /pub fn try_transfer/);
  });
});
