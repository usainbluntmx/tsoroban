/// <reference path="../../src/runtime/tsoroban.d.ts" />

@error
export enum Error {
  AlreadyFunded = 1,
  NotFunded = 2,
  AlreadyReleased = 3,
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
    this.buyer.requireAuth();
    tokenTransfer(this.token, this.buyer, contractAddress(), this.amount);
    this.funded = true;
    emit(Funded, { buyer: this.buyer, amount: this.amount });
  }

  release(): void {
    this.buyer.requireAuth();
    if (!this.funded) throw Error.NotFunded;
    if (this.released) throw Error.AlreadyReleased;
    this.released = true;
    tokenTransfer(this.token, contractAddress(), this.seller, this.amount);
    emit(Released, { to: this.seller, amount: this.amount });
  }

  refund(): void {
    if (!this.funded) throw Error.NotFunded;
    if (this.released) throw Error.AlreadyReleased;
    // Before the deadline only the seller can cancel and refund the buyer. From the deadline
    // on, the buyer can recover the funds even if the seller is gone (both branches authorize).
    if (now() < this.deadline) {
      this.seller.requireAuth();
    } else {
      this.buyer.requireAuth();
    }
    this.released = true;
    tokenTransfer(this.token, contractAddress(), this.buyer, this.amount);
    emit(Refunded, { to: this.buyer, amount: this.amount });
  }
}
