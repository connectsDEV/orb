extern crate std;

use super::*;
use num_bigint::BigUint;
use serde_json::Value;
use soroban_sdk::{
    TryFromVal,
    testutils::{EnvTestConfig, Ledger},
    xdr::{
        AccountEntry, AccountEntryExt, AccountId, LedgerEntry, LedgerEntryData, LedgerEntryExt,
        LedgerKey, LedgerKeyAccount, PublicKey, ScAddress, ScVal, SequenceNumber, Thresholds, Uint256,
    },
};
use std::{fs, path::Path, rc::Rc};

const RECEIPT: &str = "../../kit/evidence/local.json";
const KEY: &str = "../../kit/parameters/plurality-7-v1/vk-contract.json";

fn public_json(path: &str) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join(path);
    let bytes = fs::read(&file).unwrap_or_else(|err| panic!("{}: {err}", file.display()));
    serde_json::from_slice(&bytes).unwrap()
}

fn decode_hex<const N: usize>(env: &Env, json: &Value) -> BytesN<N> {
    let mut bytes = [0; N];
    hex::decode_to_slice(json.as_str().unwrap(), &mut bytes).unwrap();
    BytesN::from_array(env, &bytes)
}

fn be32(number: &BigUint) -> [u8; 32] {
    let bytes = number.to_bytes_be();
    let mut out = [0; 32];
    out[32 - bytes.len()..].copy_from_slice(&bytes);
    out
}

fn decimal(json: &Value) -> BigUint {
    json.as_str().unwrap().parse().unwrap()
}

fn point<const N: usize>(env: &Env, coords: &[&Value]) -> BytesN<N> {
    let mut bytes = [0; N];
    assert_eq!(N, 32 * coords.len());
    for (chunk, value) in bytes.chunks_exact_mut(32).zip(coords) {
        chunk.copy_from_slice(&be32(&decimal(value)));
    }
    BytesN::from_array(env, &bytes)
}

fn receipt(env: &Env) -> (Proof, Vec<BytesN<32>>) {
    let receipt = public_json(RECEIPT);
    assert_eq!(receipt["format"], "bagle/verdict/v1");
    assert_eq!(receipt["rules"], "plurality-7-v1");
    let proof = &receipt["proof"];
    assert_eq!(proof["protocol"], "groth16");
    let (a, b, c) = (&proof["pi_a"], &proof["pi_b"], &proof["pi_c"]);
    let proof = Proof {
        a: point(env, &[&a[0], &a[1]]),
        b: point(env, &[&b[0][1], &b[0][0], &b[1][1], &b[1][0]]),
        c: point(env, &[&c[0], &c[1]]),
    };
    let signals = Vec::from_iter(env, receipt["publicSignals"].as_array().unwrap().iter().map(|signal| {
        BytesN::from_array(env, &be32(&decimal(signal)))
    }));
    (proof, signals)
}

fn verification_key(env: &Env) -> VerificationKey {
    let key = public_json(KEY);
    VerificationKey {
        alpha: decode_hex(env, &key["alpha"]),
        beta: decode_hex(env, &key["beta"]),
        gamma: decode_hex(env, &key["gamma"]),
        delta: decode_hex(env, &key["delta"]),
        ic: Vec::from_iter(env, key["ic"].as_array().unwrap().iter().map(|point| decode_hex(env, point))),
    }
}

fn account(env: &Env, id: u8, exists: bool) -> Address {
    let account_id = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([id; 32])));
    if exists {
        let key = Rc::new(LedgerKey::Account(LedgerKeyAccount { account_id: account_id.clone() }));
        let entry = Rc::new(LedgerEntry {
            last_modified_ledger_seq: 0,
            data: LedgerEntryData::Account(AccountEntry {
                account_id: account_id.clone(),
                balance: 10_000_000,
                seq_num: SequenceNumber(0),
                num_sub_entries: 0,
                inflation_dest: None,
                flags: 0,
                home_domain: Default::default(),
                thresholds: Thresholds([1; 4]),
                signers: Default::default(),
                ext: AccountEntryExt::V0,
            }),
            ext: LedgerEntryExt::V0,
        });
        env.host().add_ledger_entry(&key, &entry, None).unwrap();
    }
    Address::try_from_val(env, &ScVal::Address(ScAddress::Account(account_id))).unwrap()
}

fn environment() -> (Env, Address, Address, Address, Address) {
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    let testnet = env.crypto().sha256(&Bytes::from_slice(&env, TESTNET_PASSPHRASE));
    env.ledger().set_network_id(testnet.to_array());
    let host = account(&env, 1, true);
    let author = account(&env, 2, true);
    let artist = account(&env, 3, true);
    let xlm_sac = Address::from_str(&env, TESTNET_XLM_SAC);
    (env, host, xlm_sac, author, artist)
}

fn register(
    env: &Env,
    host: &Address,
    xlm_sac: &Address,
    author: &Address,
    artist: &Address,
    vk: &VerificationKey,
) -> Address {
    let args = VerdictArgs::__constructor(host, xlm_sac, author, artist, vk);
    // Run the same interoperability tests against the CLI-built artifact when supplied.
    if let Some(path) = std::env::var_os("BAGLE_VERDICT_TEST_WASM") {
        let wasm = fs::read(path).expect("read BAGLE_VERDICT_TEST_WASM");
        env.register(wasm.as_slice(), args)
    } else {
        env.register(Verdict, args)
    }
}

#[test]
fn verifies_the_kit_gnark_proof_and_rejects_changed_statement_or_proof() {
    let (env, host, xlm_sac, author, artist) = environment();
    let contract = register(&env, &host, &xlm_sac, &author, &artist, &verification_key(&env));
    let client = VerdictClient::new(&env, &contract);
    let (proof, signals) = receipt(&env);
    assert!(client.verify(&signals, &proof));

    for index in [0, 2, 5, 9] {
        let mut changed = signals.clone();
        let mut bytes = signals.get(index).unwrap().to_array();
        bytes[31] ^= 1;
        changed.set(index, BytesN::from_array(&env, &bytes));
        assert!(!client.verify(&changed, &proof), "changed signal {index}");
    }

    let mut changed_proof = proof.clone();
    changed_proof.c = proof.a;
    assert!(!client.verify(&signals, &changed_proof));
}

#[test]
fn rejects_wrong_signal_count_and_modulus_aliases() {
    let (env, host, xlm_sac, author, artist) = environment();
    let contract = register(&env, &host, &xlm_sac, &author, &artist, &verification_key(&env));
    let client = VerdictClient::new(&env, &contract);
    let (proof, signals) = receipt(&env);
    let mut short = signals.clone();
    short.pop_back();
    assert_eq!(client.try_verify(&short, &proof), Err(Ok(VerdictError::WrongSignalCount)));
    let mut long = signals.clone();
    long.push_back(BytesN::from_array(&env, &[0; 32]));
    assert_eq!(client.try_verify(&long, &proof), Err(Ok(VerdictError::WrongSignalCount)));

    let mut noncanonical = signals.clone();
    noncanonical.set(2, BytesN::from_array(&env, &SCALAR_MODULUS));
    assert_eq!(client.try_verify(&noncanonical, &proof), Err(Ok(VerdictError::NoncanonicalSignal)));

    let alias = BigUint::from_bytes_be(&signals.get(2).unwrap().to_array()) + BigUint::from_bytes_be(&SCALAR_MODULUS);
    noncanonical.set(2, BytesN::from_array(&env, &be32(&alias)));
    assert_eq!(client.try_verify(&noncanonical, &proof), Err(Ok(VerdictError::NoncanonicalSignal)));
}

#[test]
fn verification_uses_the_constructor_key() {
    let (env, host, xlm_sac, author, artist) = environment();
    let mut other_key = verification_key(&env);
    other_key.alpha = other_key.ic.get(1).unwrap();
    let contract = register(&env, &host, &xlm_sac, &author, &artist, &other_key);
    let (proof, signals) = receipt(&env);
    assert!(!VerdictClient::new(&env, &contract).verify(&signals, &proof));
}

#[contract]
struct ConstructorTestContext;

#[test]
fn constructor_rejects_wrong_network_asset_recipients_and_key_shape() {
    let (env, host, xlm_sac, author, artist) = environment();
    let frame = env.register(ConstructorTestContext, ());
    let call = |host: &Address, asset: &Address, author: &Address, artist: &Address| {
        env.as_contract(&frame, || {
            let invalid_key = VerificationKey {
                alpha: BytesN::from_array(&env, &[0; 64]),
                beta: BytesN::from_array(&env, &[0; 128]),
                gamma: BytesN::from_array(&env, &[0; 128]),
                delta: BytesN::from_array(&env, &[0; 128]),
                ic: Vec::new(&env),
            };
            Verdict::__constructor(env.clone(), host.clone(), asset.clone(), author.clone(), artist.clone(), invalid_key)
        })
    };
    assert_eq!(call(&host, &xlm_sac, &author, &artist), Err(VerdictError::InvalidVerificationKey));
    assert_eq!(call(&host, &host, &author, &artist), Err(VerdictError::WrongAsset));
    assert_eq!(call(&host, &xlm_sac, &host, &artist), Err(VerdictError::InvalidConfiguration));
    assert_eq!(call(&host, &xlm_sac, &author, &author), Err(VerdictError::InvalidConfiguration));
    let absent = account(&env, 4, false);
    assert_eq!(call(&host, &xlm_sac, &author, &absent), Err(VerdictError::InvalidConfiguration));
    assert_eq!(call(&absent, &xlm_sac, &author, &artist), Err(VerdictError::InvalidConfiguration));
    assert_eq!(call(&host, &xlm_sac, &author, &frame), Err(VerdictError::InvalidConfiguration));
    env.ledger().set_network_id([0; 32]);
    assert_eq!(call(&host, &xlm_sac, &author, &artist), Err(VerdictError::WrongNetwork));
}
