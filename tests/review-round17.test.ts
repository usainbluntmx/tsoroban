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

describe("N5: a struct built in a local before set", () => {
  it("accepts a withdrawal whose new struct lives in a local", () => {
    const body = `  @public
  w(who: Address, x: i128): void {
    who.requireAuth();
    const s: St = this.st.get(who) ?? { amt: 0n, since: 0 };
    if (s.amt < x) throw Error.Low;
    const n: St = { amt: s.amt - x, since: s.since };
    this.st.set(who, n);
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`;
    assert.deepEqual(warningCodes(contractWith(body)), []);
  });

  it("still warns TSB103 when the local credits the balance", () => {
    const body = `  @public
  w(who: Address, x: i128): void {
    who.requireAuth();
    const s: St = this.st.get(who) ?? { amt: 0n, since: 0 };
    if (s.amt < x) throw Error.Low;
    const n: St = { amt: s.amt + x, since: s.since };
    this.st.set(who, n);
    tokenTransfer(this.tk, contractAddress(), who, x);
  }`;
    assert.deepEqual(warningCodes(contractWith(body)), ["TSB103"]);
  });
});
