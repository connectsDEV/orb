extern crate std;

use super::*;
use serde_json::Value;
use soroban_sdk::{
    Bytes, Map, MuxedAddress, Symbol, TryFromVal, Val, testutils::{Address as _, EnvTestConfig, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient}, vec,
    xdr::{Limits, ReadXdr, SorobanAuthorizationEntry},
};
use std::{fs, path::Path, process::Command, string::ToString};

struct Harness {
    env: Env,
    account: Address,
    policy: Policy,
    asset_admin: Address,
}

impl Harness {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
        env.ledger().set_protocol_version(30);
        env.ledger().set_sequence_number(100);
        env.ledger().set_timestamp(100_000);
        let network = env.crypto().sha256(&Bytes::from_slice(&env, b"Bagle spending policy offline fixture v1"));
        env.ledger().set_network_id(network.to_array());
        let asset_admin = Address::generate(&env);
        let asset = env.register_stellar_asset_contract_v2(asset_admin.clone()).address();
        let policy = Policy {
            administrator: Address::generate(&env), co_approver: Address::generate(&env), signer: Address::generate(&env),
            hybrid_key: None,
            network: network.to_bytes(), scope: BytesN::from_array(&env, &[42; 32]), asset,
            merchant: Address::generate(&env), total: 100, daily: 50, maximum_total: 150, maximum_daily: 100,
            expires_at: 500_000, expires_ledger: 2000,
        };
        let account = Address::generate(&env);
        Self { env, account, policy, asset_admin }
    }

    fn register(&self) {
        // Use the old constructor wire shape for #117 fixtures.
        let configuration: Val = self.policy.into_val(&self.env);
        let mut configuration = Map::<Symbol, Val>::try_from_val(&self.env, &configuration).unwrap();
        if self.policy.hybrid_key.is_none() { configuration.remove(Symbol::new(&self.env, "hybrid_key")); }
        if let Some(path) = std::env::var_os("BAGLE_POLICY_TEST_WASM") {
            let wasm = fs::read(path).expect("read BAGLE_POLICY_TEST_WASM");
            self.env.register_at(&self.account, wasm.as_slice(), (configuration,));
        } else {
            self.env.register_at(&self.account, SpendingAccount, (configuration,));
        }
    }

    fn client(&self) -> SpendingAccountClient<'_> { SpendingAccountClient::new(&self.env, &self.account) }

    fn permit(&self, nonce: u64, amount: i128) -> Permit {
        Permit {
            scope: self.policy.scope.clone(), obligation: self.bytes(nonce as u8), payload: self.bytes(99),
            revision: 1, nonce, amount, expires_at: 499_999, expires_ledger: 499,
        }
    }

    fn bytes(&self, octet: u8) -> BytesN<32> { BytesN::from_array(&self.env, &[octet; 32]) }

    fn mock(&self, actor: &Address, function: &str, args: Vec<soroban_sdk::Val>) {
        self.env.mock_auths(&[MockAuth {
            address: actor,
            invoke: &MockAuthInvoke { contract: &self.account, fn_name: function, args, sub_invokes: &[] },
        }]);
    }

    fn approve(&self, permit: &Permit, expected: Result<(), Denial>) {
        self.mock(&self.policy.signer, "approve", (permit.clone(),).into_val(&self.env));
        match expected {
            Ok(()) => assert_eq!(self.client().try_approve(permit), Ok(Ok(()))),
            Err(error) => assert_eq!(self.client().try_approve(permit), Err(Ok(error))),
        }
    }

    fn call(&self, to: &Address, amount: i128) -> Context {
        Context::Contract(soroban_sdk::auth::ContractContext {
            contract: self.policy.asset.clone(), fn_name: symbol_short!("transfer"),
            args: (&self.account, to, amount).into_val(&self.env),
        })
    }

    fn check(&self, permit: &Permit) -> Result<(), Result<Denial, soroban_sdk::InvokeError>> {
        let contexts = vec![&self.env, self.call(&self.policy.merchant, permit.amount)];
        self.env.try_invoke_contract_check_auth(&self.account, &permit.payload, permit.nonce.into_val(&self.env), &contexts)
    }
}

#[test]
fn exact_invocation_scope_nonce_and_obligation() {
    let h = Harness::new();
    h.register();
    let permit = h.permit(1, 25);
    assert_eq!(h.check(&permit), Err(Ok(Denial::Unknown)));
    h.mock(&h.policy.administrator, "approve", (permit.clone(),).into_val(&h.env));
    assert!(h.client().try_approve(&permit).is_err());
    let wrong_scope = Permit { scope: h.bytes(6), ..permit.clone() };
    h.approve(&wrong_scope, Err(Denial::Scope));
    h.approve(&permit, Ok(()));
    h.approve(&Permit { nonce: 2, ..permit.clone() }, Err(Denial::Replay));
    h.approve(&Permit { obligation: h.bytes(2), ..permit.clone() }, Err(Denial::Replay));
    let wrong_payload = Permit { payload: h.bytes(7), ..permit.clone() };
    assert_eq!(h.check(&wrong_payload), Err(Ok(Denial::Invocation)));
    let call = h.call(&h.policy.merchant, permit.amount);
    for contexts in [
        vec![&h.env, call.clone(), call.clone()],
        vec![&h.env, h.call(&Address::generate(&h.env), permit.amount)],
        vec![&h.env, h.call(&h.policy.merchant, permit.amount + 1)],
        vec![&h.env],
    ] {
        assert_eq!(h.env.try_invoke_contract_check_auth::<Denial>(
            &h.account, &permit.payload, permit.nonce.into_val(&h.env), &contexts), Err(Ok(Denial::Invocation)));
    }
    h.env.ledger().set_network_id([7; 32]);
    assert_eq!(h.check(&permit), Err(Ok(Denial::Scope)));
    h.env.ledger().set_network_id(h.policy.network.to_array());
    assert_eq!(h.check(&permit), Ok(()));
    assert_eq!(h.check(&permit), Err(Ok(Denial::Replay)));
    assert_eq!(h.client().spending().total, 25);
}

#[test]
fn competing_last_credit_rolling_day_clock_reset_and_cumulative_ceiling() {
    let mut h = Harness::new();
    h.policy.total = 59;
    h.register();
    let first = h.permit(1, 30);
    let competing = h.permit(2, 30);
    h.approve(&first, Ok(()));
    h.approve(&competing, Ok(()));
    h.env.ledger().set_timestamp(100_010);
    assert_eq!(h.check(&first), Ok(()));
    assert_eq!(h.check(&competing), Err(Ok(Denial::Budget)));
    let next = h.permit(3, 29);
    h.env.ledger().set_timestamp(100_009);
    h.approve(&next, Err(Denial::Clock));
    h.env.ledger().set_timestamp(186_409);
    h.approve(&next, Err(Denial::Budget));
    h.env.ledger().set_timestamp(186_410);
    h.approve(&next, Ok(()));
    assert_eq!(h.check(&next), Ok(()));
    assert_eq!(h.client().spending().rolling, 29);
    assert_eq!(h.client().spending().total, 59);
    h.approve(&h.permit(4, 1), Err(Denial::Budget));
}

#[test]
fn expiry_stop_and_revocation_fence_future_authorizations_not_past_debits() {
    for control in ["stop", "revoke"] {
        let h = Harness::new();
        h.register();
        let first = h.permit(1, 12);
        h.approve(&first, Ok(()));
        assert_eq!(h.check(&first), Ok(()));
        let expired = Permit { expires_at: 100_010, ..h.permit(2, 14) };
        let ledger_expired = Permit { expires_ledger: 110, ..h.permit(3, 14) };
        h.approve(&expired, Ok(()));
        h.approve(&ledger_expired, Ok(()));
        h.env.ledger().set_timestamp(100_010);
        assert_eq!(h.check(&expired), Err(Ok(Denial::Expired)));
        h.env.ledger().set_sequence_number(110);
        assert_eq!(h.check(&ledger_expired), Err(Ok(Denial::Expired)));
        let next = h.permit(4, 14);
        h.approve(&next, Ok(()));
        h.mock(&h.policy.signer, control, ().into_val(&h.env));
        if control == "stop" { assert!(h.client().try_stop().is_err()); }
        else { assert!(h.client().try_revoke().is_err()); }
        h.mock(&h.policy.administrator, control, ().into_val(&h.env));
        let expected = if control == "stop" { h.client().stop(); Denial::Stopped }
            else { h.client().revoke(); Denial::Revoked };
        assert_eq!(h.check(&next), Err(Ok(expected)));
        h.approve(&h.permit(5, 14), Err(expected));
        assert_eq!(h.client().spending().total, 12);
    }
}

fn bytes_from_json<const N: usize>(env: &Env, value: &Value) -> BytesN<N> {
    Bytes::from_slice(env, &hex(value)).try_into().unwrap()
}

fn hex(value: &Value) -> std::vec::Vec<u8> {
    let bytes = value.as_str().unwrap().as_bytes();
    assert_eq!(bytes.len() % 2, 0);
    bytes.chunks_exact(2).map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap()).collect()
}

fn permit_from_plan(env: &Env, plan: &Value) -> Permit {
    let permit = &plan["permit"];
    Permit {
        scope: bytes_from_json(env, &permit["scope"]), obligation: bytes_from_json(env, &permit["obligation"]),
        payload: bytes_from_json(env, &permit["payload"]), nonce: permit["nonce"].as_str().unwrap().parse().unwrap(),
        amount: permit["amount"].as_str().unwrap().parse().unwrap(), expires_at: permit["expiresAt"].as_u64().unwrap(),
        expires_ledger: permit["expiresLedger"].as_u64().unwrap() as u32, revision: permit["revision"].as_u64().unwrap() as u32,
    }
}

#[path = "test_hybrid.rs"]
mod hybrid_acceptance;

#[test]
fn public_operator_coapproval_changes_the_real_sac_spending_decision() {
    let mut h = Harness::new();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../platform/spending/contract-fixture.mjs");
    let output = Command::new("node").arg(script).args([
        &h.account, &h.policy.asset, &h.policy.merchant, &h.policy.administrator, &h.policy.co_approver, &h.policy.signer,
    ].map(|address| address.to_string().to_string())).output().expect("public operator fixture");
    assert!(output.status.success(), "{}", std::string::String::from_utf8_lossy(&output.stderr));
    let output: Value = serde_json::from_slice(&output.stdout).unwrap();
    let proposal = &output["proposal"];
    let plan = &output["plan"];
    let authorized = permit_from_plan(&h.env, plan);
    h.policy.scope = authorized.scope.clone();
    assert_eq!(h.policy.network, bytes_from_json(&h.env, &proposal["networkId"]));
    h.register();
    let proposal = BudgetChange { network: h.policy.network.clone(), account: h.account.clone(), scope: h.policy.scope.clone(),
        total: proposal["total"].as_str().unwrap().parse().unwrap(), daily: proposal["daily"].as_str().unwrap().parse().unwrap(),
        expires_at: proposal["expiresAt"].as_u64().unwrap(), revision: proposal["revision"].as_u64().unwrap() as u32 };
    let previous = h.permit(10, 20);
    h.approve(&previous, Ok(()));
    let excessive = BudgetChange { total: 151, ..proposal.clone() };
    h.mock(&h.policy.administrator, "propose_budget", (excessive.clone(),).into_val(&h.env));
    assert_eq!(h.client().try_propose_budget(&excessive), Err(Ok(Denial::Proposal)));
    let expired = BudgetChange { expires_at: 100_001, ..proposal.clone() };
    h.mock(&h.policy.administrator, "propose_budget", (expired.clone(),).into_val(&h.env));
    h.client().propose_budget(&expired);
    h.env.ledger().set_timestamp(100_001);
    h.mock(&h.policy.co_approver, "apply_budget", (expired.clone(),).into_val(&h.env));
    assert_eq!(h.client().try_apply_budget(&expired), Err(Ok(Denial::Proposal)));
    h.mock(&h.policy.administrator, "propose_budget", (proposal.clone(),).into_val(&h.env));
    h.client().propose_budget(&proposal);
    h.mock(&h.policy.administrator, "apply_budget", (proposal.clone(),).into_val(&h.env));
    assert!(h.client().try_apply_budget(&proposal).is_err());
    h.approve(&Permit { revision: 1, ..authorized.clone() }, Err(Denial::Budget));
    assert_eq!(h.client().policy().daily, 50);
    let substituted = BudgetChange { daily: 81, ..proposal.clone() };
    h.mock(&h.policy.co_approver, "apply_budget", (substituted.clone(),).into_val(&h.env));
    assert_eq!(h.client().try_apply_budget(&substituted), Err(Ok(Denial::Proposal)));
    h.mock(&h.policy.co_approver, "apply_budget", (proposal.clone(),).into_val(&h.env));
    h.client().apply_budget(&proposal);
    h.mock(&h.policy.co_approver, "apply_budget", (proposal.clone(),).into_val(&h.env));
    assert_eq!(h.client().try_apply_budget(&proposal), Err(Ok(Denial::Proposal)));
    assert_eq!(h.client().spending().revision, 2);
    assert_eq!(h.check(&previous), Err(Ok(Denial::Scope)));
    h.approve(&Permit { revision: 2, ..h.permit(11, 81) }, Err(Denial::Budget));
    h.approve(&authorized, Ok(()));

    let admin = StellarAssetClient::new(&h.env, &h.policy.asset);
    admin.mock_auths(&[MockAuth { address: &h.asset_admin, invoke: &MockAuthInvoke {
        contract: &h.policy.asset, fn_name: "mint", args: (&h.account, 100_i128).into_val(&h.env), sub_invokes: &[],
    }}]).mint(&h.account, &100);
    let entry = SorobanAuthorizationEntry::from_xdr_base64(plan["authorizationXdr"].as_str().unwrap(), Limits::none()).unwrap();
    let token = TokenClient::new(&h.env, &h.policy.asset);
    let merchant = MuxedAddress::from(&h.policy.merchant);
    let other_recipient = MuxedAddress::from(Address::generate(&h.env));
    assert!(token.set_auths(std::slice::from_ref(&entry)).try_transfer(&h.account, &other_recipient, &60).is_err());
    assert_eq!(token.balance(&h.policy.merchant), 0);
    token.set_auths(std::slice::from_ref(&entry)).transfer(&h.account, &merchant, &60);
    assert_eq!(token.balance(&h.policy.merchant), 60);
    assert_eq!(h.client().spending().total, 60);
    h.approve(&Permit { revision: 2, ..h.permit(12, 21) }, Err(Denial::Budget));
    assert!(token.set_auths(&[entry]).try_transfer(&h.account, &merchant, &60).is_err());
    assert_eq!(token.balance(&h.policy.merchant), 60);
}
