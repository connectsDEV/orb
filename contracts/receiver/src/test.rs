extern crate std;

use super::*;
use soroban_sdk::{
    IntoVal, MuxedAddress, TryFromVal, TryIntoVal, Val, Vec, map,
    testutils::{EnvTestConfig, Ledger as _, MuxedAddress as _},
    xdr,
};
use std::rc::Rc;

const TESTNET_ID: [u8; 32] = [
    0xce, 0xe0, 0x30, 0x2d, 0x59, 0x84, 0x4d, 0x32, 0xbd, 0xca, 0x91, 0x5c, 0x82, 0x03, 0xdd,
    0x44, 0xb3, 0x3f, 0xbb, 0x7e, 0xdc, 0x19, 0x05, 0x1e, 0xa3, 0x7a, 0xbe, 0xdf, 0x28, 0xec,
    0xd4, 0x72,
];
const ROUTE_A: u64 = 1;
const ROUTE_B: u64 = u64::MAX;
const STARTING_BALANCE: i64 = 100_000_000;

fn test_env(network_id: [u8; 32]) -> Env {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.ledger().set_network_id(network_id);
    env
}

fn account(env: &Env, tag: u8) -> Address {
    let id = xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256([tag; 32])));
    let key = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
        account_id: id.clone(),
    }));
    let entry = Rc::new(xdr::LedgerEntry {
        last_modified_ledger_seq: env.ledger().sequence(),
        data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
            account_id: id.clone(),
            balance: STARTING_BALANCE,
            seq_num: xdr::SequenceNumber(0),
            num_sub_entries: 0,
            inflation_dest: None,
            flags: 0,
            home_domain: Default::default(),
            thresholds: xdr::Thresholds([1; 4]),
            signers: Default::default(),
            ext: xdr::AccountEntryExt::V0,
        }),
        ext: xdr::LedgerEntryExt::V0,
    });
    env.host().add_ledger_entry(&key, &entry, None).unwrap();
    xdr::ScVal::Address(xdr::ScAddress::Account(id))
        .try_into_val(env)
        .unwrap()
}

struct Fixture {
    env: Env,
    xlm: Address,
    receiver: Address,
    authority: Address,
    sponsor: Address,
    treasury_a: Address,
    treasury_b: Address,
}

impl Fixture {
    fn new() -> Self {
        let env = test_env(TESTNET_ID);
        let xlm: Address = env
            .host()
            .invoke_function(xdr::HostFunction::CreateContract(xdr::CreateContractArgs {
                contract_id_preimage: xdr::ContractIdPreimage::Asset(xdr::Asset::Native),
                executable: xdr::ContractExecutable::StellarAsset,
            }))
            .unwrap()
            .try_into_val(&env)
            .unwrap();
        let authority = account(&env, 1);
        let sponsor = account(&env, 2);
        let treasury_a = account(&env, 3);
        let treasury_b = account(&env, 4);
        let receiver = env.register(
            Receiver,
            (
                &authority,
                &xlm,
                map![&env, (ROUTE_A, treasury_a.clone()), (ROUTE_B, treasury_b.clone())],
            ),
        );
        Self {
            env,
            xlm,
            receiver,
            authority,
            sponsor,
            treasury_a,
            treasury_b,
        }
    }

    fn source_auth(
        &self,
        source: &Address,
        contract: &Address,
        function: &str,
        args: Vec<Val>,
    ) -> [xdr::SorobanAuthorizationEntry; 1] {
        let xdr::ScAddress::Account(source) = source.into() else {
            unreachable!("test source is a classic account");
        };
        self.env.host().set_source_account(source).unwrap();
        let args: std::vec::Vec<_> = args
            .iter()
            .map(|arg| xdr::ScVal::try_from_val(&self.env, &arg).unwrap())
            .collect();
        [xdr::SorobanAuthorizationEntry {
            credentials: xdr::SorobanCredentials::SourceAccount,
            root_invocation: xdr::SorobanAuthorizedInvocation {
                function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
                    contract_address: contract.into(),
                    function_name: xdr::ScSymbol(function.as_bytes().try_into().unwrap()),
                    args: args.try_into().unwrap(),
                }),
                sub_invocations: Default::default(),
            },
        }]
    }

    fn deposit(&self, route_id: u64, amount: i128) {
        let to = MuxedAddress::new(&self.receiver, route_id);
        token::TokenClient::new(&self.env, &self.xlm)
            .set_auths(&self.source_auth(
                &self.sponsor,
                &self.xlm,
                "transfer",
                (&self.sponsor, &to, amount).into_val(&self.env),
            ))
            .transfer(&self.sponsor, to, &amount);
    }

    fn release(
        &self,
        signer: &Address,
        id: &BytesN<16>,
        route_id: u64,
        amount: i128,
    ) -> Result<
        Result<(), soroban_sdk::ConversionError>,
        Result<ReceiverError, soroban_sdk::InvokeError>,
    > {
        ReceiverClient::new(&self.env, &self.receiver)
            .set_auths(&self.source_auth(
                signer,
                &self.receiver,
                "release",
                (id, route_id, amount).into_val(&self.env),
            ))
            .try_release(id, &route_id, &amount)
    }

    fn balances(&self) -> (i128, i128, i128) {
        let xlm = token::TokenClient::new(&self.env, &self.xlm);
        (
            xlm.balance(&self.receiver),
            xlm.balance(&self.treasury_a) - i128::from(STARTING_BALANCE),
            xlm.balance(&self.treasury_b) - i128::from(STARTING_BALANCE),
        )
    }
}

#[test]
fn equal_w_deposits_share_a_balance_but_releases_follow_the_pinned_route_once() {
    let fixture = Fixture::new();
    fixture.deposit(ROUTE_A, 100);
    fixture.deposit(ROUTE_B, 100);
    assert_eq!(fixture.balances(), (200, 0, 0));

    let id = BytesN::from_array(&fixture.env, &[1; 16]);
    assert_eq!(
        fixture.release(&fixture.authority, &id, ROUTE_A, 100),
        Ok(Ok(()))
    );
    assert_eq!(fixture.balances(), (100, 100, 0));
    assert_eq!(
        fixture.release(&fixture.authority, &id, ROUTE_A, 100),
        Err(Ok(ReceiverError::AlreadyReleased))
    );
    assert_eq!(
        fixture.release(&fixture.authority, &id, ROUTE_B, 50),
        Err(Ok(ReceiverError::AlreadyReleased))
    );
    assert_eq!(fixture.balances(), (100, 100, 0));

    let next = BytesN::from_array(&fixture.env, &[2; 16]);
    assert_eq!(
        fixture.release(&fixture.authority, &next, ROUTE_B, 100),
        Ok(Ok(()))
    );
    assert_eq!(fixture.balances(), (0, 100, 100));
}

#[test]
fn invalid_and_failed_releases_neither_move_funds_nor_consume_the_allocation() {
    let fixture = Fixture::new();
    fixture.deposit(ROUTE_A, 100);
    let id = BytesN::from_array(&fixture.env, &[3; 16]);

    assert!(fixture.release(&fixture.sponsor, &id, ROUTE_A, 100).is_err());
    assert_eq!(
        fixture.release(&fixture.authority, &id, 3, 100),
        Err(Ok(ReceiverError::UnknownRoute))
    );
    for amount in [0, -1] {
        assert_eq!(
            fixture.release(&fixture.authority, &id, ROUTE_A, amount),
            Err(Ok(ReceiverError::NonPositiveAmount))
        );
    }
    assert!(fixture.release(&fixture.authority, &id, ROUTE_A, 101).is_err());
    assert_eq!(fixture.balances(), (100, 0, 0));

    assert_eq!(
        fixture.release(&fixture.authority, &id, ROUTE_A, 100),
        Ok(Ok(()))
    );
    assert_eq!(fixture.balances(), (0, 100, 0));
}

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn construction_rejects_the_testnet_asset_on_another_network() {
    let env = test_env([0; 32]);
    let authority = account(&env, 1);
    let treasury = account(&env, 2);
    let xlm = Address::from_str(&env, TESTNET_XLM_SAC);
    env.register(Receiver, (&authority, &xlm, map![&env, (ROUTE_A, treasury)]));
}

#[test]
#[should_panic(expected = "Error(Contract, #2)")]
fn construction_rejects_a_different_asset() {
    let env = test_env(TESTNET_ID);
    let authority = account(&env, 1);
    let treasury = account(&env, 2);
    let other_asset = env.register_stellar_asset_contract_v2(authority.clone()).address();
    env.register(
        Receiver,
        (&authority, &other_asset, map![&env, (ROUTE_A, treasury)]),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #3)")]
fn construction_rejects_the_release_authority_as_a_treasury() {
    let env = test_env(TESTNET_ID);
    let authority = account(&env, 1);
    let xlm = Address::from_str(&env, TESTNET_XLM_SAC);
    env.register(
        Receiver,
        (&authority, &xlm, map![&env, (ROUTE_A, authority.clone())]),
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #3)")]
fn construction_rejects_a_treasury_shared_by_distinct_routes() {
    let env = test_env(TESTNET_ID);
    let authority = account(&env, 1);
    let treasury = account(&env, 2);
    let xlm = Address::from_str(&env, TESTNET_XLM_SAC);
    env.register(
        Receiver,
        (
            &authority,
            &xlm,
            map![&env, (ROUTE_A, treasury.clone()), (ROUTE_B, treasury)],
        ),
    );
}
