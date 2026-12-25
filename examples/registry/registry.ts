// A persistent address -> Profile registry.
// Exercises struct values (field access and literals), Map.has, while, else-if and
// @temporary storage.

@error
export enum Error {
  NotRegistered = 1,
  NameTaken = 2,
  Full = 3,
}

interface Profile {
  owner: Address;
  score: u32;
  active: bool;
}

@event
export interface Registered {
  owner: Address;
  score: u32;
}

@event
export interface Bumped {
  owner: Address;
  score: u32;
}

@contract
export class Registry {
  @instance total: u32;
  @instance capacity: u32;
  @instance lastScore: u32;
  @temporary draft: u32;
  @persistent profiles: Map<Address, Profile>;

  @constructor
  init(capacity: u32): void {
    this.capacity = capacity;
  }

  register(owner: Address, score: u32): void {
    owner.requireAuth();
    const fallback: Profile = { owner: owner, score: 0, active: false };
    const existing: Profile = this.profiles.get(owner) ?? fallback;
    if (existing.active) {
      throw Error.NameTaken;
    }
    if (this.total >= this.capacity) {
      throw Error.Full;
    }
    let capped: u32 = score;
    if (capped > 100) {
      capped = 100;
    }
    const profile: Profile = { owner: owner, score: capped, active: true };
    this.profiles.set(owner, profile);
    this.total = this.total + 1;
    this.lastScore = capped;
    emit(Registered, { owner: owner, score: capped });
  }

  // Raises the score one step at a time (while loop), caps it at 100 and keeps the
  // result in @temporary storage until its TTL expires (the entry survives the transaction).
  bump(owner: Address, by: u32): u32 {
    owner.requireAuth();
    const fallback: Profile = { owner: owner, score: 0, active: false };
    const current: Profile = this.profiles.get(owner) ?? fallback;
    if (!current.active) {
      throw Error.NotRegistered;
    }
    let next: u32 = current.score;
    let i: u32 = 0;
    while (i < by) {
      next = next + 1;
      i = i + 1;
    }
    if (next > 100) {
      next = 100;
    }
    this.profiles.set(owner, { owner: current.owner, score: next, active: true });
    this.lastScore = next;
    this.draft = next;
    emit(Bumped, { owner: owner, score: next });
    return this.draft;
  }

  // Marks the profile inactive, frees one slot of `capacity` and lets the owner register
  // again later (register reactivates the entry). `total` always counts active profiles.
  deactivate(owner: Address): void {
    owner.requireAuth();
    const fallback: Profile = { owner: owner, score: 0, active: false };
    const current: Profile = this.profiles.get(owner) ?? fallback;
    if (!current.active) {
      throw Error.NotRegistered;
    }
    this.profiles.set(owner, {
      owner: current.owner,
      score: current.score,
      active: false,
    });
    this.total = this.total - 1;
  }

  scoreOf(owner: Address): u32 {
    const fallback: Profile = { owner: owner, score: 0, active: false };
    const current: Profile = this.profiles.get(owner) ?? fallback;
    if (!current.active) {
      return 0;
    }
    return current.score;
  }

  has(owner: Address): bool {
    const fallback: Profile = { owner: owner, score: 0, active: false };
    const current: Profile = this.profiles.get(owner) ?? fallback;
    return current.active;
  }

  count(): u32 {
    return this.total;
  }

  last(): u32 {
    return this.lastScore;
  }
}
