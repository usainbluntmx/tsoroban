/// <reference path="../../src/runtime/tsoroban.d.ts" />

// A fungible token with the complete SEP-41 interface: the ten methods, their argument names and
// types, and the approve, transfer, mint and burn events. Wallets and contracts that speak SEP-41
// (soroban-sdk's TokenClient, for example) can use it as they use any other token.

@error
export enum Error {
  InvalidAmount = 1,
  InsufficientBalance = 2,
  InsufficientAllowance = 3,
  InvalidExpiration = 4,
}

export interface AllowanceKey {
  owner: Address;
  spender: Address;
}

export interface Allowance {
  amount: i128;
  live_until: u32;
}

@event
export interface Approve {
  from: Address;
  spender: Address;
  amount: i128;
  live_until_ledger: u32;
}

@event
export interface Transfer {
  from: Address;
  to: Address;
  amount: i128;
  to_muxed_id?: u64;
}

@event
export interface Mint {
  to: Address;
  amount: i128;
}

@event
export interface Burn {
  from: Address;
  amount: i128;
}

@contract
export class Sep41 {
  @instance admin: Address;
  @instance token_decimals: u32;
  @instance token_name: string;
  @instance token_symbol: string;
  @persistent balances: Map<Address, i128>;
  @persistent allowances: Map<AllowanceKey, Allowance>;

  @constructor
  init(admin: Address, decimals: u32, name: string, symbol: string): void {
    this.admin = admin;
    this.token_decimals = decimals;
    this.token_name = name;
    this.token_symbol = symbol;
  }

  // Not part of SEP-41, which leaves issuing tokens to each contract.
  mint(to: Address, amount: i128): void {
    this.admin.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    this.balances.set(to, (this.balances.get(to) ?? 0n) + amount);
    emit(Mint, { to: to, amount: amount });
  }

  // An expired allowance is worth zero, whatever amount is still stored.
  @view
  allowance(from: Address, spender: Address): i128 {
    const none: Allowance = { amount: 0n, live_until: 0 };
    const allowed: Allowance = this.allowances.get({ owner: from, spender: spender }) ?? none;
    if (allowed.live_until < ledgerSequence()) return 0n;
    return allowed.amount;
  }

  approve(from: Address, spender: Address, amount: i128, live_until_ledger: u32): void {
    from.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    if (amount > 0n && live_until_ledger < ledgerSequence()) throw Error.InvalidExpiration;
    this.allowances.set({ owner: from, spender: spender }, { amount: amount, live_until: live_until_ledger });
    emit(Approve, { from: from, spender: spender, amount: amount, live_until_ledger: live_until_ledger });
  }

  @view
  balance(id: Address): i128 {
    return this.balances.get(id) ?? 0n;
  }

  transfer(from: Address, to: MuxedAddress, amount: i128): void {
    from.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    const fromBalance: i128 = this.balances.get(from) ?? 0n;
    if (fromBalance < amount) throw Error.InsufficientBalance;
    this.balances.set(from, fromBalance - amount);
    const receiver: Address = to.address();
    this.balances.set(receiver, (this.balances.get(receiver) ?? 0n) + amount);
    emit(Transfer, { from: from, to: receiver, amount: amount, to_muxed_id: to.id() });
  }

  transfer_from(spender: Address, from: Address, to: Address, amount: i128): void {
    spender.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    const none: Allowance = { amount: 0n, live_until: 0 };
    const allowed: Allowance = this.allowances.get({ owner: from, spender: spender }) ?? none;
    if (amount > 0n) {
      if (allowed.live_until < ledgerSequence()) throw Error.InsufficientAllowance;
      if (allowed.amount < amount) throw Error.InsufficientAllowance;
      this.allowances.set(
        { owner: from, spender: spender },
        { amount: allowed.amount - amount, live_until: allowed.live_until },
      );
    }
    const fromBalance: i128 = this.balances.get(from) ?? 0n;
    if (fromBalance < amount) throw Error.InsufficientBalance;
    this.balances.set(from, fromBalance - amount);
    this.balances.set(to, (this.balances.get(to) ?? 0n) + amount);
    emit(Transfer, { from: from, to: to, amount: amount });
  }

  burn(from: Address, amount: i128): void {
    from.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    const fromBalance: i128 = this.balances.get(from) ?? 0n;
    if (fromBalance < amount) throw Error.InsufficientBalance;
    this.balances.set(from, fromBalance - amount);
    emit(Burn, { from: from, amount: amount });
  }

  burn_from(spender: Address, from: Address, amount: i128): void {
    spender.requireAuth();
    if (amount < 0n) throw Error.InvalidAmount;
    const none: Allowance = { amount: 0n, live_until: 0 };
    const allowed: Allowance = this.allowances.get({ owner: from, spender: spender }) ?? none;
    if (amount > 0n) {
      if (allowed.live_until < ledgerSequence()) throw Error.InsufficientAllowance;
      if (allowed.amount < amount) throw Error.InsufficientAllowance;
      this.allowances.set(
        { owner: from, spender: spender },
        { amount: allowed.amount - amount, live_until: allowed.live_until },
      );
    }
    const fromBalance: i128 = this.balances.get(from) ?? 0n;
    if (fromBalance < amount) throw Error.InsufficientBalance;
    this.balances.set(from, fromBalance - amount);
    emit(Burn, { from: from, amount: amount });
  }

  @view
  decimals(): u32 {
    return this.token_decimals;
  }

  @view
  name(): string {
    return this.token_name;
  }

  @view
  symbol(): string {
    return this.token_symbol;
  }
}
