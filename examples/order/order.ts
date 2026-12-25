// An order that moves through a user-defined status enum.
// Exercises enum declarations, variant references, enum state and event fields, and
// equality on enums.

@error
export enum Error {
  WrongStatus = 1,
  EmptyOrder = 2,
}

enum Status {
  Created,
  Paid,
  Shipped,
  Cancelled,
}

interface Line {
  sku: u32;
  qty: u32;
  status: Status;
}

@event
export interface StatusChanged {
  buyer: Address;
  from: Status;
  to: Status;
}

@contract
export class Order {
  @instance buyer: Address;
  @instance status: Status;
  @instance total: u32;
  @persistent lines: Map<u32, Line>;

  @constructor
  init(buyer: Address): void {
    this.buyer = buyer;
    this.status = Status.Created;
  }

  addLine(index: u32, sku: u32, qty: u32): void {
    this.buyer.requireAuth();
    if (this.status != Status.Created) {
      throw Error.WrongStatus;
    }
    const line: Line = { sku: sku, qty: qty, status: Status.Created };
    this.lines.set(index, line);
    this.total = this.total + qty;
  }

  pay(): void {
    this.buyer.requireAuth();
    if (this.status != Status.Created) {
      throw Error.WrongStatus;
    }
    if (this.total == 0) {
      throw Error.EmptyOrder;
    }
    emit(StatusChanged, { buyer: this.buyer, from: this.status, to: Status.Paid });
    this.status = Status.Paid;
  }

  ship(): void {
    this.buyer.requireAuth();
    if (this.status != Status.Paid) {
      throw Error.WrongStatus;
    }
    emit(StatusChanged, { buyer: this.buyer, from: this.status, to: Status.Shipped });
    this.status = Status.Shipped;
  }

  cancel(): void {
    this.buyer.requireAuth();
    if (this.status == Status.Shipped || this.status == Status.Cancelled) {
      throw Error.WrongStatus;
    }
    emit(StatusChanged, { buyer: this.buyer, from: this.status, to: Status.Cancelled });
    this.status = Status.Cancelled;
  }

  statusOf(): Status {
    return this.status;
  }

  lineStatus(index: u32): Status {
    const fallback: Line = { sku: 0, qty: 0, status: Status.Created };
    const line: Line = this.lines.get(index) ?? fallback;
    return line.status;
  }

  totalQty(): u32 {
    return this.total;
  }
}
