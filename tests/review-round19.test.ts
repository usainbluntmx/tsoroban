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

const HEAD = `  @public
  w(who: Address, x: i128): void {
    who.requireAuth();`;

const TAIL = `    tokenTransfer(this.tk, contractAddress(), who, x);
  }`;

describe("credit survives scaling by one (round 13, P2)", () => {
  it("warns TSB103 when a credited local is multiplied or divided by one before the write", () => {
    const multiplied = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = nb * 1n;
    this.bal.set(who, nc);
${TAIL}`;
    const divided = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = nb / 1n;
    this.bal.set(who, nc);
${TAIL}`;
    assert.deepEqual(warningCodes(contractWith(multiplied)), ["TSB103"]);
    assert.deepEqual(warningCodes(contractWith(divided)), ["TSB103"]);
  });

  it("warns TSB103 for any constant multiplier of at least one, but not for a real reduction", () => {
    const doubled = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = nb * 2n;
    this.bal.set(who, nc);
${TAIL}`;
    const flipped = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = 2n * nb;
    this.bal.set(who, nc);
${TAIL}`;
    const halved = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = nb / 2n;
    this.bal.set(who, nc);
${TAIL}`;
    const zeroed = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = nb * 0n;
    this.bal.set(who, nc);
${TAIL}`;
    assert.deepEqual(warningCodes(contractWith(doubled)), ["TSB103"]);
    assert.deepEqual(warningCodes(contractWith(flipped)), ["TSB103"]);
    assert.deepEqual(warningCodes(contractWith(halved)), []);
    assert.deepEqual(warningCodes(contractWith(zeroed)), []);
  });

  it("does not treat a real remainder as a credit", () => {
    const remainder = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const r: i128 = b - x;
    const nr: i128 = r * 1n;
    this.bal.set(who, nr);
${TAIL}`;
    assert.deepEqual(warningCodes(contractWith(remainder)), []);
  });
});
