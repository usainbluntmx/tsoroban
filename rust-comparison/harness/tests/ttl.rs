//! Checks the TTL rules written in docs/mainnet.md against the generated token wasm:
//! a successful mint bumps the instance TTL to 7 days, an `Err` rolls the bump back, and a
//! `transfer` does not touch instance storage so the instance TTL keeps counting down.

use soroban_sdk::{
    testutils::{storage::Instance as _, Address as _, Ledger as _},
    Address, Env, String,
};

mod ts_token {
    soroban_sdk::contractimport!(file = "wasm/ts_token.wasm");
}

const DAY: u32 = 17_280;

fn instance_ttl(env: &Env, id: &Address) -> u32 {
    env.as_contract(id, || env.storage().instance().get_ttl())
}

#[test]
fn ttl_rules() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let name = String::from_str(&env, "Demo");
    let symbol = String::from_str(&env, "DMO");
    let id = env.register(ts_token::WASM, (admin, 7u32, name, symbol));
    let client = ts_token::Client::new(&env, &id);

    client.try_mint(&a, &1000).unwrap().unwrap();
    let after_mint = instance_ttl(&env, &id);
    assert!(
        (7 * DAY - 2..=7 * DAY).contains(&after_mint),
        "a successful mint bumps the instance to 7 days, got {after_mint}"
    );

    env.ledger().with_mut(|l| l.sequence_number += 2 * DAY);
    let two_days_later = instance_ttl(&env, &id);
    assert_eq!(two_days_later, after_mint - 2 * DAY);

    assert!(client.try_mint(&a, &-1).is_err());
    assert_eq!(
        instance_ttl(&env, &id),
        two_days_later,
        "an Err call must not extend the instance"
    );

    client.try_transfer(&a, &b, &10).unwrap().unwrap();
    assert_eq!(
        instance_ttl(&env, &id),
        two_days_later,
        "a transfer must not extend the instance"
    );

    client.try_mint(&a, &1).unwrap().unwrap();
    let after_second_mint = instance_ttl(&env, &id);
    assert!(
        (7 * DAY - 2..=7 * DAY).contains(&after_second_mint),
        "a second successful mint bumps the instance again, got {after_second_mint}"
    );
}
