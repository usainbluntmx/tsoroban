// A vault that accepts deposits of another contract's token.
// Exercises a cross-contract client: the @client interface is compiled into a typed Rust
// client (TokenClient) that invokes the token contract at the address given to clientAt.

@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  // @view: only reads the token contract (allowed inside @view methods)
  balance(owner: Address): i128;
}

@error
export enum Error {
  InvalidAmount = 1,
}

@contract
export class Vault {
  @instance owner: Address;
  @instance token: Address;
  @persistent shares: Map<Address, i128>;

  @constructor
  init(owner: Address, token: Address): void {
    this.owner = owner;
    this.token = token;
  }

  deposit(from: Address, amount: i128): i128 {
    from.requireAuth();
    if (amount <= 0n) {
      throw Error.InvalidAmount;
    }
    const token: Token = clientAt(Token, this.token);
    token.transfer(from, contractAddress(), amount);
    const current: i128 = this.shares.get(from) ?? 0n;
    this.shares.set(from, current + amount);
    return current + amount;
  }

  // Custodial payout: the owner signs a withdrawal for `to`, which burns `to`'s shares and
  // sends the matching underlying tokens to `to`. The owner cannot redirect a depositor's
  // shares to a different address; a depositor's balance can only leave to the depositor.
  withdraw(to: Address, amount: i128): i128 {
    this.owner.requireAuth();
    if (amount <= 0n) {
      throw Error.InvalidAmount;
    }
    const current: i128 = this.shares.get(to) ?? 0n;
    if (current < amount) {
      throw Error.InvalidAmount;
    }
    this.shares.set(to, current - amount);
    const token: Token = clientAt(Token, this.token);
    token.transfer(contractAddress(), to, amount);
    return current - amount;
  }

  shareOf(who: Address): i128 {
    return this.shares.get(who) ?? 0n;
  }

  // @view: read-only view over the token client.
  @view
  tokenBalance(): i128 {
    const token: Token = clientAt(Token, this.token);
    return token.balance(contractAddress());
  }

  tokenAddress(): Address {
    return this.token;
  }
}
