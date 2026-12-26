import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSource } from "../src/compiler/check.js";

const PRELUDE = `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
}
@error
export enum Error { Bad = 1 }
`;

const STATE = `  @instance tk: Address;
  @instance owner: Address;
  @instance pend: Address;
  @constructor init(tk: Address, owner: Address): void {
    this.tk = tk;
    this.owner = owner;
    this.pend = owner;
  }
`;

function contractWith(body: string): string {
  return `${PRELUDE}\n@contract\nexport class C {\n${STATE}\n${body}\n}\n`;
}

function tsb101Messages(source: string): string[] {
  return checkSource(source, "k.ts")
    .diagnostics.filter((d) => d.code === "TSB101")
    .map((d) => d.message);
}

const PAY = `@public
  pay(to: Address, x: i128): void {
    this.owner.requireAuth();
    tokenTransfer(this.tk, contractAddress(), to, x);
  }`;

// A method that pays after comparing against the field is a weaker witness than one that
// authorizes the field and pays with it.
const COMPARE_THEN_PAY = `@public
  negated(who: Address, to: Address): void {
    const bad: bool = who != this.owner;
    if (bad) throw Error.Bad;
    tokenTransfer(this.tk, contractAddress(), to, 1n);
  }`;

const PROPOSE_AND_ACCEPT = `@public
  propose(o: Address): void {
    o.requireAuth();
    this.pend = o;
  }
  @public
  accept(): void {
    this.pend.requireAuth();
    this.owner = this.pend;
  }`;

describe("TSB101 message names the method that really pays", () => {
  it("prefers the method that authorizes and pays with the field over a comparator", () => {
    const messages = tsb101Messages(contractWith(`${COMPARE_THEN_PAY}\n${PAY}\n${PROPOSE_AND_ACCEPT}`));
    assert.equal(messages.length, 1);
    assert.match(messages[0] ?? "", /'propose' lets any caller overwrite 'this\.pend', and 'pay' pays/);
  });

  it("still names the comparator when it is the only witness", () => {
    const messages = tsb101Messages(contractWith(`${COMPARE_THEN_PAY}\n${PROPOSE_AND_ACCEPT}`));
    assert.equal(messages.length, 1);
    assert.match(messages[0] ?? "", /'propose' lets any caller overwrite 'this\.pend', and 'negated' pays/);
  });
});
