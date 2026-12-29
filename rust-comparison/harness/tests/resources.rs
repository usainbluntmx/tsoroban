//! Measures the host resources of the tsoroban-generated wasm and the hand-written Rust wasm
//! for the same call. `scripts/compare-rust.sh` builds the four wasms and copies them to wasm/.

use soroban_sdk::{testutils::Address as _, Address, Env, String};

mod rs_counter {
    soroban_sdk::contractimport!(file = "wasm/rs_counter.wasm");
}
mod rs_token {
    soroban_sdk::contractimport!(file = "wasm/rs_token.wasm");
}
mod ts_counter {
    soroban_sdk::contractimport!(file = "wasm/ts_counter.wasm");
}
mod ts_token {
    soroban_sdk::contractimport!(file = "wasm/ts_token.wasm");
}

fn report(label: &str, env: &Env) {
    let r = env.cost_estimate().resources();
    println!(
        "RESULT|{label}|instructions={}|mem_bytes={}|write_entries={}|events_bytes={}|rent_ledger_bytes={}",
        r.instructions,
        r.mem_bytes,
        r.write_entries,
        r.contract_events_size_bytes,
        r.persistent_rent_ledger_bytes
    );
}

#[test]
fn counter_increment() {
    let env = Env::default();
    let id = env.register(ts_counter::WASM, ());
    let client = ts_counter::Client::new(&env, &id);
    assert_eq!(client.increment(), 1);
    report("tsoroban counter.increment", &env);

    let env = Env::default();
    let id = env.register(rs_counter::WASM, ());
    let client = rs_counter::Client::new(&env, &id);
    assert_eq!(client.increment(), 1);
    report("hand-written counter.increment", &env);
}

#[test]
fn token_transfer() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    let name = String::from_str(&env, "Demo");
    let symbol = String::from_str(&env, "DMO");
    let id = env.register(
        ts_token::WASM,
        (admin.clone(), 7u32, name.clone(), symbol.clone()),
    );
    let client = ts_token::Client::new(&env, &id);
    client.try_mint(&from, &1000).unwrap().unwrap();
    client.try_transfer(&from, &to, &100).unwrap().unwrap();
    report("tsoroban token.transfer", &env);
    assert_eq!(client.balance(&from), 900);
    assert_eq!(client.balance(&to), 100);

    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let from = Address::generate(&env);
    let to = Address::generate(&env);
    let name = String::from_str(&env, "Demo");
    let symbol = String::from_str(&env, "DMO");
    let id = env.register(rs_token::WASM, (admin, 7u32, name, symbol));
    let client = rs_token::Client::new(&env, &id);
    client.try_mint(&from, &1000).unwrap().unwrap();
    client.try_transfer(&from, &to, &100).unwrap().unwrap();
    report("hand-written token.transfer", &env);
    assert_eq!(client.balance(&from), 900);
    assert_eq!(client.balance(&to), 100);
}
