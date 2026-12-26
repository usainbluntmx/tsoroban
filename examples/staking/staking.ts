// A staking pool: stakers deposit a token, earn a fixed reward per completed period and can
// compound that reward into their position or withdraw their stake.
//
// Exercises three things at once: a cross-contract @client (Token), a struct stored in a Map
// (`Stake { amount, since }`) whose `amount` field is the stored balance TSB103 understands, and
// `now()` for the reward period.

@client
export interface Token {
  transfer(from: Address, to: Address, amount: i128): void;
  // @view: only reads the token contract (allowed inside @view methods)
  balance(owner: Address): i128;
}

@error
export enum Error {
  InvalidAmount = 1,
  NothingStaked = 2,
  TooEarly = 3,
}

// One position per staker: the staked amount and the ledger timestamp of the last reward claim.
interface Stake {
  amount: i128;
  since: u64;
}

@contract
export class Staking {
  @instance owner: Address;
  @instance token: Address;
  @instance reward: i128;
  @instance period: u64;
  @persistent positions: Map<Address, Stake>;

  // Constructors cannot throw: reward and period are checked on the first claim.
  @constructor
  init(owner: Address, token: Address, reward: i128, period: u64): void {
    this.owner = owner;
    this.token = token;
    this.reward = reward;
    this.period = period;
  }

  // stake: pull `amount` tokens from `from` and add them to their position. A new position
  // starts its period now; topping up keeps the original start time.
  stake(from: Address, amount: i128): i128 {
    from.requireAuth();
    if (amount <= 0n) {
      throw Error.InvalidAmount;
    }
    const token: Token = clientAt(Token, this.token);
    token.transfer(from, contractAddress(), amount);
    const s: Stake = this.positions.get(from) ?? { amount: 0n, since: now() };
    this.positions.set(from, { amount: s.amount + amount, since: s.since });
    return s.amount + amount;
  }

  // unstake: authorizes the staker, checks and debits the stored balance, then pays it out.
  // The voucher is the staker's own stored balance (TSB103 sees a checked and debited field).
  unstake(who: Address, amount: i128): i128 {
    who.requireAuth();
    if (amount <= 0n) {
      throw Error.InvalidAmount;
    }
    const s: Stake = this.positions.get(who) ?? { amount: 0n, since: now() };
    if (s.amount < amount) {
      throw Error.InvalidAmount;
    }
    this.positions.set(who, { amount: s.amount - amount, since: s.since });
    const token: Token = clientAt(Token, this.token);
    token.transfer(contractAddress(), who, amount);
    return s.amount - amount;
  }

  // claim: one completed period after the last claim (or stake), compound the reward into the
  // position and restart the period. Tokens only leave the contract on unstake.
  claim(who: Address): i128 {
    who.requireAuth();
    const s: Stake = this.positions.get(who) ?? { amount: 0n, since: now() };
    if (s.amount <= 0n) {
      throw Error.NothingStaked;
    }
    const elapsed: u64 = now() - s.since;
    if (elapsed < this.period) {
      throw Error.TooEarly;
    }
    if (this.reward <= 0n) {
      throw Error.InvalidAmount;
    }
    if (this.period == 0n) {
      throw Error.InvalidAmount;
    }
    this.positions.set(who, { amount: s.amount + this.reward, since: now() });
    return s.amount + this.reward;
  }

  // @view
  positionOf(who: Address): i128 {
    const s: Stake = this.positions.get(who) ?? { amount: 0n, since: 0n };
    return s.amount;
  }

  // @view
  claimableAt(who: Address): u64 {
    const s: Stake = this.positions.get(who) ?? { amount: 0n, since: 0n };
    return s.since + this.period;
  }
}
