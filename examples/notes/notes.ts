// A notes board that exercises the newer parts of the subset:
// string literals, Vec<T> (state, locals, literals and methods), for loops with
// break/continue, and a cross-contract call wrapped in tryCall so a failed token
// transfer becomes a contract error instead of a trap.

@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  // @view: only reads the token contract (allowed inside @view methods)
  balance(owner: Address): i128;
}

@error
export enum Error {
  TooMany = 1,
  NotFound = 2,
  TransferFailed = 3,
  BadAmount = 4,
  CallAborted = 5,
}

enum Kind {
  Text,
  Link,
}

interface Note {
  author: Address;
  kind: Kind;
  body: string;
}

@event
export interface Added {
  author: Address;
  index: u32;
}

@contract
export class Notes {
  @instance author: Address;
  @instance label: string;
  @instance token: Address;
  @persistent notes: Vec<Note>;
  @persistent tags: Vec<string>;
  @persistent pinned: Vec<u32>;

  @constructor
  init(author: Address, label: string, token: Address): void {
    this.author = author;
    this.label = label;
    this.token = token;
  }

  add(author: Address, body: string, kind: Kind): u32 {
    author.requireAuth();
    if (this.notes.len() >= 10) {
      throw Error.TooMany;
    }
    const note: Note = { author: author, kind: kind, body: body };
    this.notes.push(note);
    this.tags.push(body);
    emit(Added, { author: author, index: this.notes.len() - 1 });
    return this.notes.len();
  }

  labelOf(): string {
    if (this.label == "notes") {
      return "notes";
    }
    return this.label;
  }

  // Walks the notes with a for loop and stops at the requested index, then counts
  // the elements of a local Vec literal with a second loop that uses continue.
  hasNote(index: u32): bool {
    const notes: Vec<Note> = this.notes;
    let found: bool = false;
    for (let i: u32 = 0; i < notes.len(); i = i + 1) {
      if (i == index) {
        found = true;
        break;
      }
    }
    if (!found) {
      return false;
    }
    const marks: Vec<u32> = [1, 2, 3];
    let total: u32 = 0;
    for (const mark of marks) {
      if (mark == 2) {
        continue;
      }
      total = total + mark;
    }
    return total == 4;
  }

  // Pinning writes state (a persistent Vec), so it is authenticated like add(); hasNote stays
  // a pure view. Only an existing note index can be pinned.
  pin(index: u32): void {
    this.author.requireAuth();
    if (index >= this.notes.len()) {
      throw Error.NotFound;
    }
    this.pinned.push(index);
  }

  noteAt(index: u32): string {
    const fallback: Note = { author: this.author, kind: Kind.Text, body: "" };
    const notes: Vec<Note> = this.notes;
    const note: Note = notes.get(index) ?? fallback;
    return note.body;
  }

  setTag(index: u32, tag: string): void {
    this.author.requireAuth();
    if (index >= this.tags.len()) {
      throw Error.NotFound;
    }
    this.tags.set(index, tag);
  }

  tagAt(index: u32): string {
    const tags: Vec<string> = this.tags;
    return tags.get(index) ?? "";
  }

  noteCount(): u32 {
    return this.notes.len();
  }

  pinnedCount(): u32 {
    return this.pinned.len();
  }

  // tryCall returns a typed Result: Ok when the token call succeeds, or Err(InvokeError)
  // where Contract(code) is the token's own error code (#2 = InsufficientBalance,
  // #1 = InvalidAmount) and Abort means the call trapped or the host failed. The contract
  // maps each case to its own error instead of trapping.
  pay(from: Address, to: Address, amount: i128): bool {
    from.requireAuth();
    const token: Token = clientAt(Token, this.token);
    const res: Result<void> = tryCall(token.transfer(from, to, amount));
    switch (res) {
      case Result.Ok:
        return true;
      case Result.Err(err):
        switch (err) {
          case InvokeError.Contract(code):
            if (code == 2) {
              throw Error.TransferFailed;
            }
            throw Error.BadAmount;
          case InvokeError.Abort:
            throw Error.CallAborted;
        }
    }
  }

  // @view: read-only view over the token client.
  @view
  balanceOf(owner: Address): i128 {
    const token: Token = clientAt(Token, this.token);
    return token.balance(owner);
  }

  // unwrapCall is the short form when every failure maps to one error.
  // @view: read-only view over the token client.
  @view
  trustedBalance(owner: Address): i128 {
    const token: Token = clientAt(Token, this.token);
    const res: Result<i128> = tryCall(token.balance(owner));
    return unwrapCall(res, Error.CallAborted);
  }

  // A Result<T> with a value: Ok(amount) carries the token balance.
  // @view: read-only view over the token client.
  @view
  reportedBalance(owner: Address): i128 {
    const token: Token = clientAt(Token, this.token);
    const res: Result<i128> = tryCall(token.balance(owner));
    switch (res) {
      case Result.Ok(amount):
        return amount;
      case Result.Err(_):
        return 0n;
    }
  }
}
