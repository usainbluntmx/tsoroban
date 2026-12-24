/// <reference path="../../src/runtime/tsoroban.d.ts" />

@error
export enum Error {
  InvalidAmount = 1,
  InsufficientBalance = 2,
}

@event
export interface Mint {
  to: Address;
  amount: i128;
}

@event
export interface Transfer {
  from: Address;
  to: Address;
  amount: i128;
}

@contract
export class Token {
  @instance admin: Address;
  @instance decimals: u32;
  @instance name: string;
  @instance symbol: string;
  @persistent balances: Map<Address, i128>;

  @constructor
  init(admin: Address, decimals: u32, name: string, symbol: string): void {
    this.admin = admin;
    this.decimals = decimals;
    this.name = name;
    this.symbol = symbol;
  }

  mint(to: Address, amount: i128): void {
    this.admin.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    this.balances.set(to, (this.balances.get(to) ?? 0n) + amount);
    emit(Mint, { to: to, amount: amount });
  }

  balance(owner: Address): i128 {
    return this.balances.get(owner) ?? 0n;
  }

  transfer(from: Address, to: Address, amount: i128): void {
    from.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    const fromBalance: i128 = this.balances.get(from) ?? 0n;
    if (fromBalance < amount) throw Error.InsufficientBalance;
    this.balances.set(from, fromBalance - amount);
    this.balances.set(to, (this.balances.get(to) ?? 0n) + amount);
    emit(Transfer, { from: from, to: to, amount: amount });
  }
}
