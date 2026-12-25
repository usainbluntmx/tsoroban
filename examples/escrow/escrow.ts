/// <reference path="../../src/runtime/tsoroban.d.ts" />

@error
export enum Error {
  AlreadyFunded = 1,
  NotFunded = 2,
  AlreadyReleased = 3,
  InvalidAmount = 4,
}

@event
export interface Funded {
  buyer: Address;
  amount: i128;
}

@event
export interface Released {
  to: Address;
  amount: i128;
}

@event
export interface Refunded {
  to: Address;
  amount: i128;
}

@contract
export class Escrow {
  @instance buyer: Address;
  @instance seller: Address;
  @instance token: Address;
  @instance amount: i128;
  @instance deadline: u64;
  @instance funded: bool;
  @instance released: bool;

  // A @constructor cannot throw in the subset, so the amount is checked in fund().
  @constructor
  init(buyer: Address, seller: Address, token: Address, amount: i128, deadline: u64): void {
    this.buyer = buyer;
    this.seller = seller;
    this.token = token;
    this.amount = amount;
    this.deadline = deadline;
    this.funded = false;
    this.released = false;
  }

  fund(): void {
    if (this.funded) throw Error.AlreadyFunded;
    // Read the instance fields once into locals: fewer storage reads per call.
    const buyer: Address = this.buyer;
    const token: Address = this.token;
    const amount: i128 = this.amount;
    if (amount <= 0n) throw Error.InvalidAmount;
    buyer.requireAuth();
    tokenTransfer(token, buyer, contractAddress(), amount);
    this.funded = true;
    emit(Funded, { buyer: buyer, amount: amount });
  }

  release(): void {
    this.buyer.requireAuth();
    if (!this.funded) throw Error.NotFunded;
    if (this.released) throw Error.AlreadyReleased;
    const seller: Address = this.seller;
    const token: Address = this.token;
    const amount: i128 = this.amount;
    this.released = true;
    tokenTransfer(token, contractAddress(), seller, amount);
    emit(Released, { to: seller, amount: amount });
  }

  refund(): void {
    if (!this.funded) throw Error.NotFunded;
    if (this.released) throw Error.AlreadyReleased;
    const buyer: Address = this.buyer;
    const seller: Address = this.seller;
    const token: Address = this.token;
    const amount: i128 = this.amount;
    // Before the deadline only the seller can cancel and refund the buyer. From the deadline
    // on, the buyer can recover the funds even if the seller is gone (both branches authorize).
    if (now() < this.deadline) {
      seller.requireAuth();
    } else {
      buyer.requireAuth();
    }
    this.released = true;
    tokenTransfer(token, contractAddress(), buyer, amount);
    emit(Refunded, { to: buyer, amount: amount });
  }
}
