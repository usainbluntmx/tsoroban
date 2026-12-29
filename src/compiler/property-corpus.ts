// Corpus for the CI compile property: every contract here must pass `check` (no errors) and its
// generated Rust must compile with cargo (wasm32v1-none, release). Kept deterministic and small.

export interface PropertyContract {
  name: string;
  source: string;
}

export const PROPERTY_CONTRACTS: PropertyContract[] = [
  {
    name: "scope-siblings",
    source: `@contract
export class Scope {
  @persistent items: Map<Address, u32>;
  @instance count: u32;

  @public
  route(a: Address, choose: bool): u32 {
    let result: u32 = 0;
    if (choose) {
      const q: u32 = 5;
      const note: Address = a;
      this.items.set(note, q);
      result = q;
    } else {
      const q: u32 = 7;
      const note: Address = a;
      this.items.set(note, q);
      result = q;
    }
    this.count = this.count + 1;
    return result;
  }

  @view
  pick(kind: Kind): u32 {
    switch (kind) {
      case Kind.A:
        const v: u32 = 1;
        return v;
      case Kind.B:
        const v: u32 = 2;
        return v;
    }
  }
}

enum Kind { A, B }
`,
  },
  {
    name: "auth-and-map",
    source: `@error
export enum Error { Bad = 1, Full = 3 }

interface Profile { owner: Address; score: u32; active: bool }

@event
export interface Registered { owner: Address; score: u32 }

@contract
export class Registry {
  @instance owner: Address;
  @instance total: u32;
  @instance capacity: u32;
  @temporary draft: u32;
  @persistent profiles: Map<Address, Profile>;

  @constructor
  init(owner: Address, capacity: u32): void {
    this.owner = owner;
    this.capacity = capacity;
  }

  register(who: Address, score: u32): void {
    who.requireAuth();
    if (who != this.owner) {
      throw Error.Bad;
    }
    if (this.profiles.has(who)) throw Error.Full;
    let capped: u32 = score;
    if (capped > 100) {
      capped = 100;
    }
    const profile: Profile = { owner: who, score: capped, active: true };
    this.profiles.set(who, profile);
    this.total = this.total + 1;
    this.draft = capped;
    emit(Registered, { owner: who, score: capped });
  }

  @view
  scoreOf(who: Address): u32 {
    const fallback: Profile = { owner: who, score: 0, active: false };
    const current: Profile = this.profiles.get(who) ?? fallback;
    return current.score;
  }
}
`,
  },
  {
    name: "union-and-event-struct",
    source: `interface Item { owner: Address; count: u32 }

@union
export interface Command {
  Add(item: Item): void;
  Pause: void;
}

@event
export interface Seen { item: Item; tag: Symbol }

@contract
export class Board {
  @instance paused: bool;
  @instance last: u32;
  @persistent totals: Map<Address, u32>;

  @constructor
  init(paused: bool): void {
    this.paused = paused;
  }

  apply(cmd: Command, actor: Address, rounds: u32): bool {
    switch (cmd) {
      case Command.Add(item): {
        actor.requireAuth();
        this.totals.set(item.owner, item.count);
        const local: Vec<u32> = [item.count];
        for (let i: u32 = 0; i < rounds; i = i + 1) {
          this.totals.set(actor, i + (local.get(0) ?? 0));
        }
        emit(Seen, { item: item, tag: "v1_ok" });
        this.last = item.count;
        return this.last < rounds == (rounds > 0);
      }
      case Command.Pause:
        return this.paused;
    }
  }
}
`,
  },
  {
    name: "clients-result",
    source: `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  // @view
  balance(owner: Address): i128;
}

@error
export enum Error { Failed = 1, Aborted = 2 }

@contract
export class Vault {
  @instance token: Address;
  @persistent shares: Map<Address, i128>;

  @constructor
  init(token: Address): void {
    this.token = token;
  }

  deposit(from: Address, amount: i128): i128 {
    from.requireAuth();
    if (amount <= 0n) throw Error.Failed;
    const token: Token = clientAt(Token, this.token);
    token.transfer(from, contractAddress(), amount);
    const current: i128 = this.shares.get(from) ?? 0n;
    this.shares.set(from, current + amount);
    return current + amount;
  }

  @view
  tokenBalance(): i128 {
    const token: Token = clientAt(Token, this.token);
    const res: Result<i128> = tryCall(token.balance(contractAddress()));
    switch (res) {
      case Result.Ok(amount):
        return amount;
      case Result.Err(_):
        return 0n;
    }
  }

  @view
  balanceOf(owner: Address): i128 {
    const token: Token = clientAt(Token, this.token);
    const res: Result<i128> = tryCall(token.balance(owner));
    return unwrapCall(res, Error.Aborted);
  }
}
`,
  },
  {
    name: "loops-and-clones",
    source: `@event
export interface Tick { who: Address; n: u32 }

@contract
export class Looper {
  @instance rounds: u32;
  @persistent marks: Map<Address, u32>;
  @persistent log: Vec<u32>;

  @constructor
  init(rounds: u32): void {
    this.rounds = rounds;
  }

  run(who: Address, limit: u32): u32 {
    who.requireAuth();
    let total: u32 = 0;
    for (let i: u32 = 0; i < limit; i = i + 1) {
      this.marks.set(who, i);
      emit(Tick, { who: who, n: i });
      total = total + i;
    }
    let j: u32 = 0;
    while (j < limit) {
      this.log.push(j);
      j = j + 1;
    }
    const values: Vec<u32> = [1, 2, 3];
    let sum: u32 = 0;
    for (const value of values) {
      if (value == 2) {
        continue;
      }
      sum = sum + value;
      if (sum > 100) {
        break;
      }
    }
    return total + sum;
  }

  @view
  count(): u32 {
    return this.log.len();
  }
}
`,
  },
  {
    name: "temporary-and-structs",
    source: `interface Box { count: u32; label: string }

@contract
export class Temp {
  @temporary draft: u32;
  @instance box: Box;
  @instance token: Address;

  @constructor
  init(seed: Box, token: Address): void {
    this.box = seed;
    this.token = token;
  }

  @view
  readDraft(): u32 {
    return this.draft;
  }

  @view
  boxCount(): u32 {
    return this.box.count;
  }

  @public
  writeDraft(n: u32): void {
    this.draft = n;
  }
}
`,
  },
  {
    name: "no-state-ttl-pruning",
    source: `@contract
export class Quiet {
  @instance owner: Address;

  @constructor
  init(owner: Address): void {
    this.owner = owner;
  }

  @view
  ping(): bool {
    return true;
  }
}
`,
  },
  {
    name: "strings-symbols-errors",
    source: `@error
export enum Error { TooMany = 1, NotFound = 2 }

@event
export interface Tagged { tag: Symbol; note: string }

@contract
export class Notes {
  @instance author: Address;
  @instance label: string;
  @persistent notes: Vec<string>;
  @persistent tags: Map<u32, string>;

  @constructor
  init(author: Address, label: string): void {
    this.author = author;
    this.label = label;
  }

  add(body: string): u32 {
    this.author.requireAuth();
    if (this.notes.len() >= 10) {
      throw Error.TooMany;
    }
    this.notes.push(body);
    emit(Tagged, { tag: "v1_ok", note: body });
    return this.notes.len();
  }

  @view
  at(index: u32): string {
    return this.tags.get(index) ?? "";
  }

  setTag(index: u32, tag: string): void {
    this.author.requireAuth();
    if (index >= this.notes.len()) {
      throw Error.NotFound;
    }
    this.tags.set(index, tag);
  }
}
`,
  },
  {
    name: "math-and-comparisons",
    source: `@contract
export class Math {
  @instance n: u32;
  @persistent values: Map<u32, i128>;

  @public
  compute(a: u32, b: u32, c: bool): i128 {
    const left: u32 = (a + b) * a;
    const min64: i64 = -9223372036854775808n;
    const min128: i128 = -170141183460469231731687303715884105728n;
    const max128: i128 = 170141183460469231731687303715884105727n;
    this.values.set(0, min128);
    this.values.set(1, max128);
    this.n = left;
    const chained: bool = a < b == c;
    if (chained && !(a == b)) {
      return min128;
    }
    return max128;
  }
}
`,
  },
  {
    name: "constructor-validation",
    source: `@error
export enum Error { InvalidAmount = 4 }

@contract
export class Escrow {
  @instance buyer: Address;
  @instance amount: i128;
  @instance token: Address;

  @constructor
  init(buyer: Address, token: Address, amount: i128): void {
    this.buyer = buyer;
    this.token = token;
    this.amount = amount;
  }

  fund(): void {
    const buyer: Address = this.buyer;
    const token: Address = this.token;
    const amount: i128 = this.amount;
    if (amount <= 0n) throw Error.InvalidAmount;
    buyer.requireAuth();
    tokenTransfer(token, buyer, contractAddress(), amount);
  }
}
`,
  },
  {
    name: "public-own-funds-guarded",
    source: `@error
export enum Error { Bad = 1 }

@contract
export class Guarded {
  @instance owner: Address;
  @instance token: Address;

  @constructor
  init(owner: Address, token: Address): void {
    this.owner = owner;
    this.token = token;
  }

  drain(to: Address, amount: i128): void {
    const owner: Address = this.owner;
    owner.requireAuth();
    if (amount <= 0n) throw Error.Bad;
    tokenTransfer(this.token, contractAddress(), to, amount);
  }

  @view
  balanceOf(owner: Address, token: Address): i128 {
    const caller: Address = owner;
    const tokenHandle: Token = clientAt(Token, token);
    return tokenHandle.balance(caller);
  }
}

@client
export interface Token {
  // @view
  balance(owner: Address): i128;
  transfer(from: Address, to: Address, amount: i128): void;
}
`,
  },
  {
    name: "scope-vec-siblings",
    source: `@contract
export class VecScope {
  @persistent log: Vec<u32>;

  @public
  route(xs: Vec<u32>, ys: Vec<u32>, v: u32): u32 {
    if (v > 1) {
      const q: Vec<u32> = xs;
      return q.len();
    } else {
      const q: Vec<u32> = ys;
      return q.len();
    }
  }

  @public
  shadow(xs: Vec<u32>, ys: Vec<u32>, v: u32): u32 {
    if (v > 1) {
      const q: u32 = 1;
      return q;
    }
    const q: Vec<u32> = xs;
    const q_2: Vec<u32> = ys;
    return q_2.len();
  }

  @public
  mutate(a: Vec<u32>, b: Vec<u32>, v: u32): u32 {
    if (v > 1) {
      let q: Vec<u32> = a;
      q.push(1);
      return q.len();
    } else {
      let q: Vec<u32> = b;
      q.push(2);
      return q.len();
    }
  }
}
`,
  },
  {
    name: "vec-state-nullish",
    source: `@contract
export class VecNull {
  @persistent list: Vec<u32>;

  @public
  push(v: u32): void {
    this.list.push(v);
  }

  @view
  first(): u32 {
    return this.list.get(0) ?? 0;
  }
}
`,
  },
  {
    name: "big-literals",
    source: `@contract
export class Big {
  @instance n: u32;

  @constructor
  init(): void {
    this.n = 3000000000;
  }

  @public
  cmp(): bool {
    return 3000000000 > 1;
  }

  @public
  neg(x: i64): i64 {
    const y: i64 = -2147483649n;
    return x + y;
  }
}
`,
  },
  {
    name: "vec-empty-isempty",
    source: `@contract
export class Vacios {
  @persistent list: Vec<u32>;
  @persistent mapa: Map<u32, Vec<u32>>;
  @instance n: u32;

  @constructor
  init(list: Vec<u32>): void {
    this.list = [];
    this.n = 0;
  }

  @public
  vacia(list: Vec<u32>): bool {
    const local: Vec<u32> = [];
    this.mapa.set(1, []);
    return this.list.isEmpty() && local.isEmpty() && list.isEmpty();
  }

  @public
  clear(): void {
    this.list = [];
  }

  @public
  regrow(x: u32): u32 {
    let v: Vec<u32> = [];
    v.push(x);
    v.set(0, x + 1);
    return v.get(0) ?? 0;
  }

  @view
  first(): u32 {
    return this.list.get(0) ?? this.n;
  }
}
`,
  },
  {
    name: "fallback-laziness",
    source: `@client
export interface Oracle {
  fetch(k: u32): u32;
}

@contract
export class Laziness {
  @instance n: u32;
  @instance tk: Address;
  @persistent precios: Map<u32, u32>;
  @persistent deltas: Map<u32, i64>;

  @constructor
  init(tk: Address): void {
    this.tk = tk;
    this.n = 3;
  }

  @public
  fromCall(k: u32): u32 {
    const o: Oracle = clientAt(Oracle, this.tk);
    return this.precios.get(k) ?? o.fetch(k);
  }

  @public
  fromBinary(k: u32, x: u32): u32 {
    return this.precios.get(k) ?? (10 / x);
  }

  @public
  fromUnary(k: u32): i64 {
    const base: i64 = 2n;
    return this.deltas.get(k) ?? -base;
  }

  @public
  fromState(k: u32): u32 {
    return this.precios.get(k) ?? this.n;
  }

  @public
  fromLocal(k: u32): u32 {
    const fallback: u32 = 7;
    return this.precios.get(k) ?? fallback;
  }
}
`,
  },
  {
    name: "language-surface",
    source: `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  // @view
  balance(owner: Address): i128;
}

@error
export enum Error {
  Bad = 1,
  NotFound = 2,
}

enum Status {
  Created,
  Paid,
}

@union
export interface Cmd {
  Set(value: u32): void;
  Clear: void;
}

interface Profile {
  score: u32;
  active: bool;
}

@event
export interface Changed {
  who: Address;
  value: u32;
}

@contract
export class Surface {
  @instance owner: Address;
  @instance n: u32;
  @instance flag: bool;
  @instance status: Status;
  @instance label: string;
  @instance tag: Symbol;
  @instance tk: Address;
  @persistent list: Vec<u32>;
  @persistent names: Vec<string>;
  @persistent mapa: Map<u32, u32>;
  @persistent profiles: Map<Address, Profile>;
  @temporary scratch: u64;

  @constructor
  init(owner: Address, tk: Address): void {
    this.owner = owner;
    this.tk = tk;
    this.n = 0;
    this.flag = false;
    this.status = Status.Created;
    this.label = "surface";
    this.tag = "v1";
    this.list = [];
    this.names = [];
    this.scratch = 0n;
  }

  @public
  typed(a: u32, b: u64, c: i64, d: i128, who: Address, t: string, m: Symbol, p: Profile, v: Vec<u32>): i128 {
    who.requireAuth();
    const sum: i128 = d + 1n;
    const mix: i64 = c - 2n;
    const zero: i64 = 0n;
    const wide: u64 = b + 1n;
    const word: string = t;
    const sym: Symbol = m;
    const score: u32 = p.score;
    const ok: bool = p.active == true;
    const empty: bool = v.isEmpty();
    const size: u32 = v.len();
    const first: u32 = v.get(0) ?? 0;
    const has: u32 = this.mapa.get(a) ?? 1;
    const there: bool = this.mapa.has(a);
    const now_: u64 = now();
    if (ok == false && there == false) {
      this.scratch = wide;
    }
    if (mix < zero) {
      this.n = this.n + 1;
    }
    if (empty == false || size > 0) {
      this.scratch = this.scratch + now_;
    }
    this.n = a + first + has + score;
    this.flag = !ok;
    this.label = word;
    this.tag = sym;
    this.scratch = this.scratch + 1n;
    return sum + d;
  }

  @public
  collections(x: u32): u32 {
    this.list.push(x);
    this.list.set(0, x + 1);
    this.mapa.set(x, x);
    this.names.push("n");
    const local: Vec<u32> = [1, 2, 3];
    let total: u32 = 0;
    for (const item of local) {
      if (item == 2) continue;
      total = total + item;
    }
    for (let i: u32 = 0; i < local.len(); i = i + 1) {
      if (i == 0) continue;
      total = total + (local.get(i) ?? 0);
    }
    let w: u32 = 0;
    while (w < 2) {
      w = w + 1;
      if (w == 1) continue;
      break;
    }
    const any: bool = this.list.isEmpty() || this.names.isEmpty();
    const prof: Profile = { score: total, active: any };
    this.profiles.set(this.owner, prof);
    return total + w;
  }

  @public
  dispatch(cmd: Cmd): u32 {
    switch (cmd) {
      case Cmd.Set(value):
        this.n = value;
      case Cmd.Clear: {
        this.n = 0;
      }
    }
    switch (this.status) {
      case Status.Created:
        return this.n;
      case Status.Paid:
        return this.n + 1;
      default:
        return this.n;
    }
  }

  @public
  pay(to: Address, amount: i128): bool {
    this.owner.requireAuth();
    if (amount <= 0n) {
      throw Error.Bad;
    }
    const token: Token = clientAt(Token, this.tk);
    const res: Result<void> = tryCall(token.transfer(contractAddress(), to, amount));
    switch (res) {
      case Result.Ok:
        return true;
      case Result.Err(err):
        switch (err) {
          case InvokeError.Contract(code):
            if (code == 1) {
              throw Error.Bad;
            }
            throw Error.NotFound;
          case InvokeError.Abort:
            throw Error.NotFound;
        }
    }
  }

  @public
  short(to: Address, amount: i128): i128 {
    this.owner.requireAuth();
    const token: Token = clientAt(Token, this.tk);
    const res: Result<i128> = tryCall(token.balance(to));
    const bal: i128 = unwrapCall(res, Error.NotFound);
    tokenTransfer(this.tk, contractAddress(), to, amount);
    emit(Changed, { who: to, value: this.n });
    return bal;
  }

  @public
  reported(to: Address): i128 {
    const token: Token = clientAt(Token, this.tk);
    const res: Result<i128> = tryCall(token.balance(to));
    switch (res) {
      case Result.Ok(amount):
        return amount;
      case Result.Err(_):
        return 0n;
    }
  }

  // @view: reads state only plus the @view-marked client method
  @view
  peek(): u32 {
    if (this.label == "surface") {
      return this.mapa.get(0) ?? this.n;
    }
    return this.n;
  }

  // @view: reads the token through its @view-marked method
  @view
  extBalance(who: Address): i128 {
    const token: Token = clientAt(Token, this.tk);
    return token.balance(who);
  }
}
`,
  },
  {
    name: "chained-nullish",
    source: `@contract
export class Chain {
  @instance n: u32;
  @persistent m: Map<u32, u32>;
  @persistent list: Vec<u32>;

  @constructor
  init(): void {
    this.n = 5;
  }

  @public
  fromMap(k: u32): u32 {
    return this.m.get(k) ?? this.m.get(k + 1) ?? this.n;
  }

  @public
  fromVec(i: u32): u32 {
    return this.list.get(i) ?? this.list.get(i + 1) ?? this.n;
  }
}
`,
  },
  {
    name: "vault-withdraw",
    source: `@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
}

@error
export enum Error {
  Low = 1,
}

@contract
export class Vault {
  @instance token: Address;
  @persistent bal: Map<Address, i128>;

  @constructor
  init(token: Address): void {
    this.token = token;
  }

  @public
  withdraw(who: Address, x: i128): void {
    who.requireAuth();
    const b: i128 = this.bal.get(who) ?? 0n;
    if (b < x) throw Error.Low;
    this.bal.set(who, b - x);
    tokenTransfer(this.token, contractAddress(), who, x);
  }
}
`,
  },
  {
    name: "composite-keys-and-muxed",
    source: `interface Pair { owner: Address; spender: Address }
interface Slot { round: u32; open: bool; label: Symbol }
interface Entry { amount: i128; until: u32 }

@event
export interface Moved { from: Address; to: Address; amount: i128; to_muxed_id?: u64; memo?: string; seq?: u32; ok?: bool }

@contract
export class Keys {
  @persistent allowances: Map<Pair, Entry>;
  @persistent slots: Map<Slot, i128>;
  @instance last: u32;

  @public
  move_(from: Address, to: MuxedAddress, amount: i128, note: string): i128 {
    from.requireAuth();
    const receiver: Address = to.address();
    const key: Pair = { owner: from, spender: receiver };
    const old: Entry = this.allowances.get(key) ?? { amount: 0n, until: 0 };
    this.allowances.set(key, { amount: old.amount + amount, until: ledgerSequence() + 10 });
    this.allowances.set({ owner: to.address(), spender: from }, old);
    this.slots.set({ round: old.until, open: true, label: "a" }, amount);
    const tag: u64 = to.id() ?? 7n;
    this.last = ledgerSequence();
    emit(Moved, { from: from, to: receiver, amount: amount, to_muxed_id: to.id(), memo: note });
    emit(Moved, { from: from, to: to.address(), amount: amount, to_muxed_id: tag, seq: this.last, ok: true });
    emit(Moved, { from: from, to: receiver, amount: amount });
    return this.slots.get({ round: old.until, open: true, label: "a" }) ?? 0n;
  }

  @view
  has(owner: Address, spender: Address): bool {
    return this.allowances.has({ owner: owner, spender: spender });
  }

  @view
  expired(owner: Address, spender: Address): bool {
    const none: Entry = { amount: 0n, until: 0 };
    const e: Entry = this.allowances.get({ owner: owner, spender: spender }) ?? none;
    return e.until < ledgerSequence();
  }
}
`,
  },
];
