//! Hand-written counter, equivalent to `examples/counter/counter.ts`.
#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, Env};

const DAY: u32 = 17_280;
const BUMP: u32 = 7 * DAY;
const THRESHOLD: u32 = BUMP - DAY;

#[contracttype]
#[derive(Clone)]
enum Key {
    Count,
}

#[contract]
pub struct Counter;

#[contractimpl]
impl Counter {
    pub fn increment(env: Env) -> u32 {
        env.storage().instance().extend_ttl(THRESHOLD, BUMP);
        let next: u32 = env
            .storage()
            .instance()
            .get::<Key, u32>(&Key::Count)
            .unwrap_or(0)
            + 1;
        env.storage().instance().set(&Key::Count, &next);
        next
    }

    pub fn value(env: Env) -> u32 {
        env.storage().instance().extend_ttl(THRESHOLD, BUMP);
        env.storage().instance().get::<Key, u32>(&Key::Count).unwrap_or(0)
    }
}
