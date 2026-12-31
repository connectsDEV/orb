extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, EnvTestConfig, Ledger};
use std::{fs, panic::{AssertUnwindSafe, catch_unwind}};

const TESTNET: &str = "Test SDF Network ; September 2015";
const OFFLINE: &str = "Bagle spending policy offline fixture v1";
const MAINNET: &str = "Public Global Stellar Network ; September 2015";
const WRONG_TESTNET: &str = "Test SDF Network ; September 2016";

fn network(env: &Env, passphrase: &str) -> BytesN<32> {
    env.crypto().sha256(&Bytes::from_slice(env, passphrase.as_bytes())).to_bytes()
}

fn constructor_case(
    register: impl Fn(&Env, &Address, Policy),
    ledger: &str,
    declared: &str,
    hybrid: bool,
    accepted: bool,
) {
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    env.ledger().set_protocol_version(30);
    env.ledger().set_sequence_number(100);
    env.ledger().set_timestamp(100_000);
    env.ledger().set_network_id(network(&env, ledger).to_array());
    let account = Address::generate(&env);
    let policy = Policy {
        administrator: Address::generate(&env), co_approver: Address::generate(&env), signer: Address::generate(&env),
        hybrid_key: hybrid.then(|| BytesN::from_array(&env, &[1; 1952])),
        network: network(&env, declared), scope: BytesN::from_array(&env, &[42; 32]), asset: Address::generate(&env),
        merchant: Address::generate(&env), total: 100, daily: 50, maximum_total: 150, maximum_daily: 100,
        expires_at: 500_000, expires_ledger: 2000,
    };
    // SDK registration runs the real host constructor and panics if it refuses.
    let result = catch_unwind(AssertUnwindSafe(|| register(&env, &account, policy.clone())));
    if accepted {
        result.unwrap_or_else(|error| std::panic::resume_unwind(error));
        let client = SpendingAccountClient::new(&env, &account);
        let stored = client.policy();
        assert_eq!(stored.network, policy.network);
        assert_eq!(stored.hybrid_key, policy.hybrid_key);
        assert_eq!(stored.daily, 50);
        assert_eq!(client.spending().revision, 1);
    } else {
        assert!(result.is_err(), "constructor accepted ledger {ledger}, declaration {declared}, hybrid {hybrid}");
    }
}

fn testnet_matrix(register: impl Fn(&Env, &Address, Policy)) {
    constructor_case(&register, TESTNET, TESTNET, true, true);
    constructor_case(&register, TESTNET, TESTNET, false, false);
    for other in [OFFLINE, MAINNET, WRONG_TESTNET] {
        for hybrid in [true, false] {
            constructor_case(&register, other, other, hybrid, false);
            constructor_case(&register, other, TESTNET, hybrid, false);
            constructor_case(&register, TESTNET, other, hybrid, false);
        }
    }
}

#[test]
fn testnet_constructor_native() {
    testnet_matrix(|env, account, policy| { env.register_at(account, SpendingAccount, (policy,)); });
}

#[test]
fn testnet_constructor_real_wasm() {
    let wasm = fs::read(std::env::var_os("BAGLE_TESTNET_POLICY_WASM")
        .expect("set BAGLE_TESTNET_POLICY_WASM to the separate CLI-built candidate"))
        .expect("read CLI-built Testnet policy Wasm");
    testnet_matrix(|env, account, policy| { env.register_at(account, wasm.as_slice(), (policy,)); });
}

#[test]
fn offline_constructor_real_wasm_keeps_its_guard() {
    let wasm = fs::read(std::env::var_os("BAGLE_POLICY_TEST_WASM")
        .expect("set BAGLE_POLICY_TEST_WASM to the reviewed #120 CLI build"))
        .expect("read CLI-built offline policy Wasm");
    let register = |env: &Env, account: &Address, policy| { env.register_at(account, wasm.as_slice(), (policy,)); };
    constructor_case(&register, OFFLINE, OFFLINE, true, true);
    for other in [TESTNET, MAINNET, WRONG_TESTNET] {
        constructor_case(&register, other, other, true, false);
        constructor_case(&register, other, OFFLINE, true, false);
        constructor_case(&register, OFFLINE, other, true, false);
    }
}
