// A board driven by a payload enum: a @union with a unit variant and two variants that carry
// data. The contract switches over the command, binds the payload and applies it.

@error
export enum Error {
  Paused = 1,
  InvalidName = 2,
}

@union
export interface Command {
  Pause: void;
  Rename(name: string): void;
  Add(owner: Address, amount: i128): void;
}

@event
export interface Applied {
  by: Address;
  command: Command;
  result: u32;
}

@contract
export class Board {
  @instance owner: Address;
  @instance paused: bool;
  @instance name: string;
  @instance total: i128;
  @persistent balances: Map<Address, i128>;

  @constructor
  init(owner: Address, name: string): void {
    this.owner = owner;
    this.name = name;
  }

  // Exhaustive switch without default: every variant is covered.
  apply(command: Command): u32 {
    this.owner.requireAuth();
    let result: u32 = 0;
    switch (command) {
      case Command.Pause:
        this.paused = true;
        result = 1;
      case Command.Rename(newName):
        if (newName == "") {
          throw Error.InvalidName;
        }
        this.name = newName;
        result = 2;
      case Command.Add(who, amount):
        if (this.paused) {
          throw Error.Paused;
        }
        const current: i128 = this.balances.get(who) ?? 0n;
        this.balances.set(who, current + amount);
        this.total = this.total + amount;
        result = 3;
    }
    emit(Applied, { by: this.owner, command: command, result: result });
    return result;
  }

  // A switch whose cases all return: the method is accepted as always returning.
  describe(command: Command): u32 {
    switch (command) {
      case Command.Pause:
        return 0;
      case Command.Rename(newName):
        if (newName == "admin") {
          return 1;
        }
        return 2;
      case Command.Add(who, amount):
        if (amount > 1000n) {
          return 4;
        }
        return 3;
    }
  }

  isPaused(): bool {
    return this.paused;
  }

  currentName(): string {
    return this.name;
  }

  balanceOf(who: Address): i128 {
    return this.balances.get(who) ?? 0n;
  }

  totalMoved(): i128 {
    return this.total;
  }
}
