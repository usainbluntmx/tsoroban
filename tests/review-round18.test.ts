import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";

const PRELUDE = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
}
@error
export enum Error { Low = 1 }
interface St { amt: i128; since: u32 }
`;

function contractWith(body: string): string {
  return `${PRELUDE}
@contract
export class C {
  @instance tk: Address;
  @persistent bal: Map<Address, i128>;
  @persistent st: Map<Address, St>;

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

describe("credits and remainders through locals", () => {
  it("warns TSB103 when the credited balance is copied to a second local, added to or subtracted from", () => {
    const copy = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = nb;
    this.bal.set(who, nc);
${TAIL}`;
    const added = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = nb + 1n;
    this.bal.set(who, nc);
${TAIL}`;
    const subtracted = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b + x;
    const nc: i128 = nb - 1n;
    this.bal.set(who, nc);
${TAIL}`;
    assert.deepEqual(warningCodes(contractWith(copy)), ["TSB103"]);
    assert.deepEqual(warningCodes(contractWith(added)), ["TSB103"]);
    assert.deepEqual(warningCodes(contractWith(subtracted)), ["TSB103"]);
  });

  it("still accepts a copied remainder, scalar or struct local", () => {
    const scalar = `${HEAD}
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    const nb: i128 = b - x;
    const nc: i128 = nb;
    this.bal.set(who, nc);
${TAIL}`;
    const struct = `${HEAD}
    const s: St = this.st.get(who) ?? { amt: 0n, since: 0 };
    if (s.amt < x) throw Error.Low;
    const n: St = { amt: s.amt - x, since: s.since };
    const m: St = n;
    this.st.set(who, m);
${TAIL}`;
    assert.deepEqual(warningCodes(contractWith(scalar)), []);
    assert.deepEqual(warningCodes(contractWith(struct)), []);
  });
});
