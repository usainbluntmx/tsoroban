// Host tests for examples/sep41, appended to its generated tests by scripts/sep41-check.mjs.
// The token is called through soroban-sdk's own TokenClient, the client other contracts use for
// any SEP-41 token, so a wrong method name, argument type or return type fails here.
mod sep41 {
    extern crate std;

    use crate::{ContractError, Sep41, Sep41Client};
    use soroban_sdk::testutils::{
        Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke, MuxedAddress as _,
    };
    use soroban_sdk::token::TokenClient;
    use soroban_sdk::xdr::{self, ReadXdr as _};
    use soroban_sdk::{map, symbol_short, vec, Address, Env, IntoVal, Map, MuxedAddress, String, Symbol, Val};

    struct Setup {
        env: Env,
        id: Address,
        admin: Address,
        alice: Address,
        bob: Address,
        carol: Address,
    }

    /// Alice starts with 1000 tokens at ledger 100.
    fn setup() -> Setup {
        let env = Env::default();
        env.ledger().set_sequence_number(100);
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let id = env.register(
            Sep41,
            (admin.clone(), 7u32, String::from_str(&env, "Orbit Dollar"), String::from_str(&env, "ORB")),
        );
        let (alice, bob, carol) = (Address::generate(&env), Address::generate(&env), Address::generate(&env));
        Sep41Client::new(&env, &id).mint(&alice, &1000);
        Setup { env, id, admin, alice, bob, carol }
    }

    /// The last event published by the token: its topics and its data as a map.
    fn last_event(s: &Setup) -> (soroban_sdk::Vec<Val>, Map<Symbol, Val>) {
        let events = s.env.events().all().filter_by_contract(&s.id);
        let xdr::ContractEventBody::V0(body) = events.events().last().unwrap().body.clone();
        let mut topics = vec![&s.env];
        for topic in body.topics.iter() {
            topics.push_back(<Val as soroban_sdk::TryFromVal<Env, xdr::ScVal>>::try_from_val(&s.env, topic).unwrap());
        }
        let data = <Val as soroban_sdk::TryFromVal<Env, xdr::ScVal>>::try_from_val(&s.env, &body.data).unwrap();
        (topics, data.into_val(&s.env))
    }

    #[test]
    fn has_the_ten_methods_of_the_sdk_token_interface() {
        fn inputs(spec: &[u8]) -> (std::string::String, std::vec::Vec<(std::string::String, xdr::ScSpecTypeDef)>) {
            let xdr::ScSpecEntry::FunctionV0(f) = xdr::ScSpecEntry::from_xdr(spec, xdr::Limits::none()).unwrap() else {
                panic!("not a function");
            };
            let args = f.inputs.iter().map(|i| (i.name.to_utf8_string_lossy(), i.type_.clone())).collect();
            (f.name.0.to_utf8_string_lossy(), args)
        }
        macro_rules! same {
            ($($spec:ident),*) => { $(
                assert_eq!(inputs(&Sep41::$spec()), inputs(&soroban_sdk::token::TokenFnSpec::$spec()));
            )* };
        }
        same!(
            spec_xdr_allowance, spec_xdr_approve, spec_xdr_balance, spec_xdr_transfer, spec_xdr_transfer_from,
            spec_xdr_burn, spec_xdr_burn_from, spec_xdr_decimals, spec_xdr_name, spec_xdr_symbol
        );
    }

    #[test]
    fn metadata() {
        let s = setup();
        let token = TokenClient::new(&s.env, &s.id);
        assert_eq!(token.decimals(), 7);
        assert_eq!(token.name(), String::from_str(&s.env, "Orbit Dollar"));
        assert_eq!(token.symbol(), String::from_str(&s.env, "ORB"));
    }

    #[test]
    fn mint_and_burn_events() {
        let s = setup();
        let (topics, data) = last_event(&s);
        assert_eq!(topics, (symbol_short!("mint"), &s.alice).into_val(&s.env));
        assert_eq!(data, map![&s.env, (symbol_short!("amount"), 1000i128.into_val(&s.env))]);

        TokenClient::new(&s.env, &s.id).burn(&s.alice, &300);
        let (topics, data) = last_event(&s);
        assert_eq!(topics, (symbol_short!("burn"), &s.alice).into_val(&s.env));
        assert_eq!(data, map![&s.env, (symbol_short!("amount"), 300i128.into_val(&s.env))]);
        assert_eq!(TokenClient::new(&s.env, &s.id).balance(&s.alice), 700);
    }

    #[test]
    fn transfer_to_plain_and_muxed_addresses() {
        let s = setup();
        let token = TokenClient::new(&s.env, &s.id);
        let muxed_id = Symbol::new(&s.env, "to_muxed_id");

        token.transfer(&s.alice, &s.bob, &100);
        let (topics, data) = last_event(&s);
        assert_eq!(topics, (symbol_short!("transfer"), &s.alice, &s.bob).into_val(&s.env));
        // SEP-41 lets the to_muxed_id entry be absent when there is no id.
        assert_eq!(data, map![&s.env, (symbol_short!("amount"), 100i128.into_val(&s.env))]);

        // The id of an M... address goes to the event and the tokens to the account behind it.
        let muxed = MuxedAddress::generate(&s.env);
        token.transfer(&s.alice, &muxed, &50);
        let (topics, data) = last_event(&s);
        assert_eq!(topics, (symbol_short!("transfer"), &s.alice, &muxed.address()).into_val(&s.env));
        let published: Option<u64> = data.get(muxed_id).unwrap().into_val(&s.env);
        assert!(muxed.id().is_some());
        assert_eq!(published, muxed.id());

        assert_eq!(token.balance(&s.alice), 850);
        assert_eq!(token.balance(&s.bob), 100);
        assert_eq!(token.balance(&muxed.address()), 50);
    }

    #[test]
    fn transfer_to_self_keeps_the_balance() {
        let s = setup();
        let token = TokenClient::new(&s.env, &s.id);
        token.transfer(&s.alice, &s.alice, &400);
        assert_eq!(token.balance(&s.alice), 1000);
        token.approve(&s.alice, &s.bob, &400, &200);
        token.transfer_from(&s.bob, &s.alice, &s.alice, &400);
        assert_eq!(token.balance(&s.alice), 1000);
        assert_eq!(token.allowance(&s.alice, &s.bob), 0);
    }

    #[test]
    fn allowance_is_spent_and_keeps_its_expiration() {
        let s = setup();
        let token = TokenClient::new(&s.env, &s.id);
        assert_eq!(token.allowance(&s.alice, &s.bob), 0);
        token.approve(&s.alice, &s.bob, &500, &200);
        let (topics, data) = last_event(&s);
        assert_eq!(topics, (symbol_short!("approve"), &s.alice, &s.bob).into_val(&s.env));
        assert_eq!(
            data,
            map![
                &s.env,
                (symbol_short!("amount"), 500i128.into_val(&s.env)),
                (Symbol::new(&s.env, "live_until_ledger"), 200u32.into_val(&s.env))
            ]
        );
        // Each (owner, spender) pair is a different entry.
        assert_eq!(token.allowance(&s.bob, &s.alice), 0);
        assert_eq!(token.allowance(&s.alice, &s.carol), 0);

        token.transfer_from(&s.bob, &s.alice, &s.carol, &200);
        let (topics, _) = last_event(&s);
        assert_eq!(topics, (symbol_short!("transfer"), &s.alice, &s.carol).into_val(&s.env));
        token.burn_from(&s.bob, &s.alice, &100);
        let (topics, _) = last_event(&s);
        assert_eq!(topics, (symbol_short!("burn"), &s.alice).into_val(&s.env));
        assert_eq!(token.allowance(&s.alice, &s.bob), 200);
        assert_eq!(token.balance(&s.alice), 700);
        assert_eq!(token.balance(&s.carol), 200);
        assert_eq!(token.balance(&s.bob), 0);

        // Valid through ledger 200, worth zero from 201 on.
        s.env.ledger().set_sequence_number(200);
        assert_eq!(token.allowance(&s.alice, &s.bob), 200);
        s.env.ledger().set_sequence_number(201);
        assert_eq!(token.allowance(&s.alice, &s.bob), 0);
        let expired = Sep41Client::new(&s.env, &s.id).try_transfer_from(&s.bob, &s.alice, &s.carol, &1);
        assert_eq!(expired, Err(Ok(ContractError::InsufficientAllowance)));
        let expired = Sep41Client::new(&s.env, &s.id).try_burn_from(&s.bob, &s.alice, &1);
        assert_eq!(expired, Err(Ok(ContractError::InsufficientAllowance)));
    }

    #[test]
    fn approve_replaces_and_revokes() {
        let s = setup();
        let token = TokenClient::new(&s.env, &s.id);
        token.approve(&s.alice, &s.bob, &500, &200);
        token.approve(&s.alice, &s.bob, &30, &150);
        assert_eq!(token.allowance(&s.alice, &s.bob), 30);
        // A past expiration is only accepted when the amount is zero.
        token.approve(&s.alice, &s.bob, &0, &0);
        assert_eq!(token.allowance(&s.alice, &s.bob), 0);
        let past = Sep41Client::new(&s.env, &s.id).try_approve(&s.alice, &s.bob, &1, &99);
        assert_eq!(past, Err(Ok(ContractError::InvalidExpiration)));
        token.approve(&s.alice, &s.bob, &1, &100);
        assert_eq!(token.allowance(&s.alice, &s.bob), 1);
    }

    #[test]
    fn rejects_overspending_and_negative_amounts() {
        let s = setup();
        let token = Sep41Client::new(&s.env, &s.id);
        token.approve(&s.alice, &s.bob, &5000, &200);
        token.approve(&s.alice, &s.carol, &10, &200);
        let short = Err(Ok(ContractError::InsufficientBalance));
        assert_eq!(token.try_transfer(&s.alice, &s.bob, &1001), short);
        assert_eq!(token.try_burn(&s.alice, &1001), short);
        assert_eq!(token.try_transfer_from(&s.bob, &s.alice, &s.carol, &1001), short);
        assert_eq!(token.try_burn_from(&s.bob, &s.alice, &1001), short);
        let allowance = Err(Ok(ContractError::InsufficientAllowance));
        assert_eq!(token.try_transfer_from(&s.carol, &s.alice, &s.bob, &11), allowance);
        assert_eq!(token.try_burn_from(&s.carol, &s.alice, &11), allowance);
        let negative = Err(Ok(ContractError::InvalidAmount));
        assert_eq!(token.try_mint(&s.alice, &-1), negative);
        assert_eq!(token.try_approve(&s.alice, &s.bob, &-1, &200), negative);
        assert_eq!(token.try_transfer(&s.alice, &s.bob, &-1), negative);
        assert_eq!(token.try_transfer_from(&s.bob, &s.alice, &s.carol, &-1), negative);
        assert_eq!(token.try_burn(&s.alice, &-1), negative);
        assert_eq!(token.try_burn_from(&s.bob, &s.alice, &-1), negative);
        // A failed transfer_from leaves the allowance as it was.
        assert_eq!(token.allowance(&s.alice, &s.bob), 5000);
        assert_eq!(token.allowance(&s.alice, &s.carol), 10);
        assert_eq!(token.balance(&s.alice), 1000);
    }

    /// Only `signer` signs, and only this call: any other signature the token asks for is missing.
    fn signed_by(s: &Setup, signer: &Address, fn_name: &str, args: soroban_sdk::Vec<Val>) -> bool {
        let invoke = MockAuthInvoke { contract: &s.id, fn_name, args: args.clone(), sub_invokes: &[] };
        s.env.mock_auths(&[MockAuth { address: signer, invoke: &invoke }]);
        let result = s.env.try_invoke_contract::<(), soroban_sdk::Error>(&s.id, &Symbol::new(&s.env, fn_name), args);
        matches!(result, Ok(Ok(())))
    }

    #[test]
    fn each_method_needs_the_right_signature() {
        let s = setup();
        let env = &s.env;
        let (a, b, c) = (&s.alice, &s.bob, &s.carol);
        // (method, arguments, who must sign, who must not be enough)
        let cases: [(&str, soroban_sdk::Vec<Val>, &Address, &Address); 6] = [
            ("mint", (a, 5i128).into_val(env), &s.admin, a),
            ("approve", (a, b, 500i128, 200u32).into_val(env), a, b),
            ("transfer", (a, c, 5i128).into_val(env), a, c),
            ("transfer_from", (b, a, c, 5i128).into_val(env), b, a),
            ("burn", (a, 5i128).into_val(env), a, &s.admin),
            ("burn_from", (b, a, 5i128).into_val(env), b, a),
        ];
        for (name, args, signer, other) in cases {
            assert!(!signed_by(&s, other, name, args.clone()), "{name} accepted the wrong signer");
            assert!(signed_by(&s, signer, name, args), "{name} rejected the right signer");
        }
    }
}
