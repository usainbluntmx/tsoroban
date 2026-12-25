import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildContract } from "../src/compiler/build.js";
import { checkSource } from "../src/compiler/check.js";

const PRELUDE = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
}
@error
export enum Error { No = 1 }
`;

const STATE = `
  @instance token: Address;
  @instance owner: Address;
  @persistent bal: Map<Address, i128>;
  @persistent admins: Map<Address, bool>;
  @constructor init(token: Address, owner: Address): void {
    this.token = token;
    this.owner = owner;
  }
`;

function contractWith(body: string): string {
  return `${PRELUDE}\n@contract\nexport class C {\n${STATE}\n${body}\n}\n`;
}

function warningCodes(source: string): string[] {
  return checkSource(source, "y1.ts")
    .diagnostics.filter((d) => d.severity === "warning")
    .map((d) => d.code);
}

// Y1: a balance only vouches for a payout when the same Map is debited for the signer on the
// same path, before the payout.
const MUST_WARN: Record<string, string> = {
  "debit-in-conditional-branch": `debitOtherBranch(who: Address, x: i128, c: bool): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) { throw Error.No; }
    if (c) { this.bal.set(who, b - x); }
    tokenTransfer(this.token, contractAddress(), who, x);
  }`,
  "debit-unrelated-key": `debitUnrelatedKey(who: Address, k: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) { throw Error.No; }
    this.bal.set(k, 0n);
    tokenTransfer(this.token, contractAddress(), who, x);
  }`,
  "no-debit-at-all": `withdrawNoDebit(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.No;
    tokenTransfer(this.token, contractAddress(), who, x);
  }`,
  "debit-after-payout": `debitAfterPayout(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.No;
    tokenTransfer(this.token, contractAddress(), who, x);
    this.bal.set(who, b - x);
  }`,
};

const MUST_STAY_CLEAN: Record<string, string> = {
  "vault-withdraw": `withdraw(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.No;
    this.bal.set(who, b - x);
    tokenTransfer(this.token, contractAddress(), who, x);
  }`,
  "withdraw-via-alias": `withdrawAlias(who: Address, x: i128): void {
    who.requireAuth();
    const w: Address = who;
    const b: i128 = this.bal.get(w) ?? 0n;
    if (b < x) throw Error.No;
    this.bal.set(w, b - x);
    tokenTransfer(this.token, contractAddress(), who, x);
  }`,
  "withdraw-inline-balance": `withdrawInline(who: Address, x: i128): void {
    who.requireAuth();
    if ((this.bal.get(who) ?? 0n) < x) throw Error.No;
    this.bal.set(who, (this.bal.get(who) ?? 0n) - x);
    tokenTransfer(this.token, contractAddress(), who, x);
  }`,
  "whitelist-map": `claim(who: Address, x: i128): void {
    who.requireAuth();
    const ok: bool = this.admins.get(who) ?? false;
    if (!ok) throw Error.No;
    tokenTransfer(this.token, contractAddress(), who, x);
  }`,
  "whitelist-has": `claim2(who: Address, x: i128): void {
    who.requireAuth();
    if (!this.admins.has(who)) throw Error.No;
    tokenTransfer(this.token, contractAddress(), who, x);
  }`,
};

describe("Y1: a balance vouches only with a same-path debit for the signer before the payout", () => {
  for (const [name, body] of Object.entries(MUST_WARN)) {
    it(`warns TSB103 for ${name}`, () => {
      const codes = warningCodes(contractWith(body));
      assert.deepEqual(codes, ["TSB103"], `${name}: got ${codes.join(", ") || "no warnings"}`);
    });
  }

  for (const [name, body] of Object.entries(MUST_STAY_CLEAN)) {
    it(`leaves ${name} clean`, () => {
      assert.deepEqual(warningCodes(contractWith(body)), [], name);
    });
  }

  it("blocks the misplaced debit at the mainnet/MCP gate", () => {
    const result = buildContract(contractWith(MUST_WARN["debit-in-conditional-branch"] as string), "y1.ts", {
      outRoot: mkdtempSync(join(tmpdir(), "tsoroban-y1-")),
      runStellar: false,
      denyAuthWarnings: true,
    });
    assert.equal(result.ok, false);
    assert.match(result.toolOutput ?? "", /TSB100\/TSB103/);
  });
});
