//! Hand-written token, equivalent to `examples/token/token.ts`.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, String,
};

const DAY: u32 = 17_280;
const INSTANCE_BUMP: u32 = 7 * DAY;
const INSTANCE_THRESHOLD: u32 = INSTANCE_BUMP - DAY;
const BALANCE_BUMP: u32 = 30 * DAY;
const BALANCE_THRESHOLD: u32 = BALANCE_BUMP - DAY;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    InsufficientBalance = 2,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Admin,
    Decimals,
    Name,
    Symbol,
    Balance(Address),
}

#[contractevent]
struct Mint {
    #[topic]
    to: Address,
    amount: i128,
}

#[contractevent]
struct Transfer {
    #[topic]
    from: Address,
    #[topic]
    to: Address,
    amount: i128,
}

#[contract]
pub struct Token;

#[contractimpl]
impl Token {
    pub fn __constructor(env: Env, admin: Address, decimals: u32, name: String, symbol: String) {
        let storage = env.storage().instance();
        storage.set(&Key::Admin, &admin);
        storage.set(&Key::Decimals, &decimals);
        storage.set(&Key::Name, &name);
        storage.set(&Key::Symbol, &symbol);
    }

    pub fn mint(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_THRESHOLD, INSTANCE_BUMP);
        let admin: Address = env.storage().instance().get(&Key::Admin).unwrap();
        admin.require_auth();
        if amount < 0 {
            return Err(Error::InvalidAmount);
        }
        let key = Key::Balance(to.clone());
        let balance = read_balance(&env, &key);
        write_balance(&env, &key, balance + amount);
        Mint { to, amount }.publish(&env);
        Ok(())
    }

    pub fn balance(env: Env, owner: Address) -> i128 {
        read_balance(&env, &Key::Balance(owner))
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) -> Result<(), Error> {
        from.require_auth();
        if amount < 0 {
            return Err(Error::InvalidAmount);
        }
        let from_key = Key::Balance(from.clone());
        let from_balance = read_balance(&env, &from_key);
        if from_balance < amount {
            return Err(Error::InsufficientBalance);
        }
        write_balance(&env, &from_key, from_balance - amount);
        let to_key = Key::Balance(to.clone());
        let to_balance = read_balance(&env, &to_key);
        write_balance(&env, &to_key, to_balance + amount);
        Transfer { from, to, amount }.publish(&env);
        Ok(())
    }
}

fn read_balance(env: &Env, key: &Key) -> i128 {
    let entry: Option<i128> = env.storage().persistent().get(key);
    if entry.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(key, BALANCE_THRESHOLD, BALANCE_BUMP);
    }
    entry.unwrap_or(0)
}

fn write_balance(env: &Env, key: &Key, value: i128) {
    env.storage().persistent().set(key, &value);
    env.storage()
        .persistent()
        .extend_ttl(key, BALANCE_THRESHOLD, BALANCE_BUMP);
}
