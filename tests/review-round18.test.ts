import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";

const PRELUDE = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
}
@error
export enum Error { Low = 1 }
`;

function contractWith(body: string): string {
  return `${PRELUDE}
@contract
export class C {
  @instance tk: Address;
  @persistent bal: Map<Address, i128>;

  @constructor
  init(tk: Address): void {
    this.tk = tk;
  }

${body}
}
`;
}

function warningCodes(source: string): string[] {
  return checkSource(source, "k.ts")
    .diagnostics.filter((d) => d.severity === "warning" && d.code !== "TSB100")
    .map((d) => d.code);
}

describe("credit through two locals", () => {
  it("warns TSB103 when the credited balance is copied to a second local", () => {
    const body = `  @public
  w(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = nb;
    this.bal.set(who, nc);
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`;
    assert.deepEqual(warningCodes(contractWith(body)), ["TSB103"]);
  });

  it("still accepts the remainder copied to a second local", () => {
    const body = `  @public
  w(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b - x;
    const nc: i128 = nb;
    this.bal.set(who, nc);
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`;
    assert.deepEqual(warningCodes(contractWith(body)), []);
  });
});
